import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { WebSocket } from "ws";
import type {
  ClientMessage,
  CreateSessionResponse,
  ServerMessage,
} from "@barcode/protocol";
import { loadConfig } from "../dist/config.js";
import { buildServer } from "../dist/server.js";

/** Exercises the real HTTP + WebSocket surface, not just the session store. */

let close: (() => Promise<void>) | null = null;
let origin = "";
let wsOrigin = "";

before(async () => {
  const config = loadConfig({
    PORT: "0",
    SERVE_STATIC: "false",
    PUBLIC_ORIGIN: "http://127.0.0.1",
  });
  const server = await buildServer(config);
  await server.app.listen({ port: 0, host: "127.0.0.1" });

  const address = server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("no address");
  origin = `http://127.0.0.1:${address.port}`;
  wsOrigin = `ws://127.0.0.1:${address.port}/ws`;
  close = server.close;
});

after(async () => {
  await close?.();
});

async function createSession(): Promise<CreateSessionResponse> {
  const response = await fetch(`${origin}/api/session`, { method: "POST" });
  assert.equal(response.status, 200);
  return (await response.json()) as CreateSessionResponse;
}

/** A WebSocket that queues inbound frames so tests can await them in order. */
class TestClient {
  private queue: ServerMessage[] = [];
  private waiters: ((message: ServerMessage) => void)[] = [];
  readonly socket: WebSocket;

  constructor(url: string) {
    this.socket = new WebSocket(url);
    this.socket.on("message", (data) => {
      const message = JSON.parse(data.toString()) as ServerMessage;
      const waiter = this.waiters.shift();
      if (waiter) waiter(message);
      else this.queue.push(message);
    });
  }

  async ready(): Promise<void> {
    if (this.socket.readyState === WebSocket.OPEN) return;
    await new Promise<void>((resolve, reject) => {
      this.socket.once("open", resolve);
      this.socket.once("error", reject);
    });
  }

  send(message: ClientMessage): void {
    this.socket.send(JSON.stringify(message));
  }

  next(timeoutMs = 2000): Promise<ServerMessage> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out")), timeoutMs);
      this.waiters.push((message) => {
        clearTimeout(timer);
        resolve(message);
      });
    });
  }

  close(): void {
    this.socket.close();
  }
}

async function connectReceiver(session: CreateSessionResponse): Promise<TestClient> {
  const client = new TestClient(wsOrigin);
  await client.ready();
  client.send({
    type: "hello",
    role: "receiver",
    sessionId: session.sessionId,
    token: session.receiverToken,
  });
  const hello = await client.next();
  assert.equal(hello.type, "hello_ok");
  return client;
}

async function connectScanner(
  session: CreateSessionResponse,
  token = session.pairToken,
): Promise<{ client: TestClient; scannerToken?: string }> {
  const client = new TestClient(wsOrigin);
  await client.ready();
  client.send({
    type: "hello",
    role: "scanner",
    sessionId: session.sessionId,
    token,
    label: "Pixel 9",
  });
  const hello = await client.next();
  assert.equal(hello.type, "hello_ok");
  return {
    client,
    ...(hello.type === "hello_ok" && hello.scannerToken
      ? { scannerToken: hello.scannerToken }
      : {}),
  };
}

describe("HTTP surface", () => {
  it("creates a session and marks the response uncacheable", async () => {
    const response = await fetch(`${origin}/api/session`, { method: "POST" });
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.match(response.headers.get("x-robots-tag") ?? "", /noindex/);
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");

    const body = (await response.json()) as CreateSessionResponse;
    assert.ok(body.pairUrl.includes("#"));
  });

  it("creates a session when the caller sends a JSON content-type and no body", async () => {
    // Exactly what the receiver's fetch put on the wire. Fastify's default parser
    // rejects it with FST_ERR_CTP_EMPTY_JSON_BODY before the route runs, so every
    // session the receiver tried to create failed with a 400 — while a request
    // without the header succeeded, which is why it went unnoticed.
    const response = await fetch(`${origin}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as CreateSessionResponse;
    assert.ok(body.sessionId);
    assert.ok(body.pairUrl.includes("#"));
  });

  it("still rejects a malformed JSON body", async () => {
    const response = await fetch(`${origin}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    assert.equal(response.status, 400);
  });

  it("disallows indexing via robots.txt", async () => {
    const response = await fetch(`${origin}/robots.txt`);
    assert.match(await response.text(), /Disallow: \/,?/);
  });

  it("reports health without exposing session contents", async () => {
    const response = await fetch(`${origin}/healthz`);
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(body["ok"], true);
    assert.equal(typeof body["sessions"], "number");
    assert.deepEqual(Object.keys(body).sort(), ["ok", "sessions"]);
  });
});

describe("pairing over WebSocket", () => {
  it("relays a scan from phone to browser", async () => {
    const session = await createSession();
    const receiver = await connectReceiver(session);
    const { client: scanner } = await connectScanner(session);

    const connected = await receiver.next();
    assert.equal(connected.type, "scanner_connected");

    const value = "ABCD-EFGH-IJKL-MNOP";
    scanner.send({
      type: "scan",
      id: "scan-1",
      value,
      format: "CODE_128",
      ts: new Date().toISOString(),
    });

    const delivered = await receiver.next();
    assert.equal(delivered.type, "scan");
    assert.equal(delivered.type === "scan" && delivered.value, value);

    const ack = await scanner.next();
    assert.equal(ack.type, "scan_ack");
    assert.equal(ack.type === "scan_ack" && ack.id, "scan-1");

    receiver.close();
    scanner.close();
  });

  it("refuses a second phone on a spent pairing token", async () => {
    const session = await createSession();
    const receiver = await connectReceiver(session);
    const { client: first } = await connectScanner(session);

    const second = new TestClient(wsOrigin);
    await second.ready();
    second.send({
      type: "hello",
      role: "scanner",
      sessionId: session.sessionId,
      token: session.pairToken,
    });

    const rejected = await second.next();
    assert.equal(rejected.type, "error");
    assert.equal(rejected.type === "error" && rejected.code, "already_paired");

    receiver.close();
    first.close();
    second.close();
  });

  it("rejects a bad token without revealing whether the session exists", async () => {
    const session = await createSession();
    const client = new TestClient(wsOrigin);
    await client.ready();
    client.send({
      type: "hello",
      role: "receiver",
      sessionId: session.sessionId,
      token: "wrong",
    });

    const error = await client.next();
    assert.equal(error.type, "error");
    assert.equal(error.type === "error" && error.code, "invalid_token");
    client.close();
  });

  it("rejects a scan sent before the handshake", async () => {
    const client = new TestClient(wsOrigin);
    await client.ready();
    client.send({
      type: "scan",
      id: "x",
      value: "V",
      format: "QR_CODE",
      ts: new Date().toISOString(),
    });

    const error = await client.next();
    assert.equal(error.type, "error");
    assert.equal(error.type === "error" && error.code, "protocol_error");
    client.close();
  });

  it("stops a receiver from pushing scans into its own session", async () => {
    const session = await createSession();
    const receiver = await connectReceiver(session);

    receiver.send({
      type: "scan",
      id: "x",
      value: "INJECTED",
      format: "QR_CODE",
      ts: new Date().toISOString(),
    });

    const error = await receiver.next();
    assert.equal(error.type, "error");
    assert.equal(error.type === "error" && error.code, "protocol_error");
    receiver.close();
  });

  it("re-pairs on request and lets a new phone in", async () => {
    const session = await createSession();
    const receiver = await connectReceiver(session);
    const { client: original } = await connectScanner(session);
    await receiver.next(); // scanner_connected

    receiver.send({ type: "repair" });
    const reissued = await receiver.next();
    assert.equal(reissued.type, "pair_token");
    if (reissued.type !== "pair_token") throw new Error("unreachable");
    assert.notEqual(reissued.pairToken, session.pairToken);

    const evicted = await original.next();
    assert.equal(evicted.type, "session_ended");

    const { client: replacement } = await connectScanner(session, reissued.pairToken);
    replacement.close();
    receiver.close();
    original.close();
  });

  it("ends the session for both sides on request", async () => {
    const session = await createSession();
    const receiver = await connectReceiver(session);
    const { client: scanner } = await connectScanner(session);
    await receiver.next(); // scanner_connected

    receiver.send({ type: "end_session" });

    const receiverEnd = await receiver.next();
    const scannerEnd = await scanner.next();
    assert.equal(receiverEnd.type, "session_ended");
    assert.equal(scannerEnd.type, "session_ended");

    // The credential is dead: reconnecting with it must fail.
    const retry = new TestClient(wsOrigin);
    await retry.ready();
    retry.send({
      type: "hello",
      role: "receiver",
      sessionId: session.sessionId,
      token: session.receiverToken,
    });
    const error = await retry.next();
    assert.equal(error.type, "error");
    assert.equal(error.type === "error" && error.code, "invalid_session");

    retry.close();
    receiver.close();
    scanner.close();
  });

  it("buffers scans across a receiver reconnect", async () => {
    const session = await createSession();
    const receiver = await connectReceiver(session);
    const { client: scanner } = await connectScanner(session);
    await receiver.next(); // scanner_connected

    receiver.close();
    await scanner.next(); // receiver_disconnected

    scanner.send({
      type: "scan",
      id: "buffered-1",
      value: "WHILE-AWAY",
      format: "CODE_39",
      ts: new Date().toISOString(),
    });
    const ack = await scanner.next();
    assert.equal(ack.type, "scan_ack");

    const rejoined = await connectReceiver(session);
    const flushed = await rejoined.next();
    assert.equal(flushed.type, "scan");
    assert.equal(flushed.type === "scan" && flushed.value, "WHILE-AWAY");

    rejoined.close();
    scanner.close();
  });
});
