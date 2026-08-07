import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { SessionStore } from "../dist/sessions.js";
import { FakePeer, scan } from "./helpers.ts";

/**
 * The logging rules in docs/security.md are the easiest thing in this codebase
 * to break by accident — one `log.debug({msg})` would do it — and the hardest to
 * notice, because nothing fails. So they get a test that fails loudly.
 */

/** Captures everything written to stdout and stderr for the duration of `run`. */
function captureOutput(run: () => void): string {
  const chunks: string[] = [];
  const collect = (chunk: unknown): boolean => {
    chunks.push(String(chunk));
    return true;
  };

  const outMock = mock.method(process.stdout, "write", collect);
  const errMock = mock.method(process.stderr, "write", collect);
  try {
    run();
  } finally {
    outMock.mock.restore();
    errMock.mock.restore();
  }
  return chunks.join("");
}

const SECRET_VALUE = "ZZTOP-SECRET-KEY-9931-QQ";

describe("logging never leaks scan content", () => {
  it("keeps the scanned value out of stdout and stderr", () => {
    const output = captureOutput(() => {
      const store = new SessionStore({
        publicOrigin: "https://scanner.example",
        wsUrl: "wss://scanner.example/ws",
        maxSessions: 10,
      });
      const created = store.create();
      const receiver = new FakePeer();
      const scanner = new FakePeer();

      store.attachReceiver(created.sessionId, created.receiverToken, receiver);
      store.attachScanner(created.sessionId, created.pairToken, scanner, "Pixel 9");
      store.submitScan(created.sessionId, scanner, scan(SECRET_VALUE));

      // Also exercise the buffered path, which logs separately.
      store.detach(created.sessionId, "receiver", receiver);
      store.submitScan(created.sessionId, scanner, scan(SECRET_VALUE));
      store.end(created.sessionId, "ended_by_receiver");
    });

    assert.ok(output.length > 0, "expected the run to log something at all");
    assert.ok(
      !output.includes(SECRET_VALUE),
      "scan value must never appear in log output",
    );
    // The useful, non-sensitive facts should still be there.
    assert.match(output, /scan_received/);
    assert.match(output, /"length":24/);
  });

  it("keeps tokens and pairing URLs out of the log", () => {
    let created: { pairToken: string; receiverToken: string; pairUrl: string } | null =
      null;

    const output = captureOutput(() => {
      const store = new SessionStore({
        publicOrigin: "https://scanner.example",
        wsUrl: "wss://scanner.example/ws",
        maxSessions: 10,
      });
      created = store.create();
      const receiver = new FakePeer();
      store.attachReceiver(created.sessionId, created.receiverToken, receiver);

      // Failed auth is exactly the path most likely to log what was presented.
      store.attachScanner(created.sessionId, "wrong-token", new FakePeer(), undefined);
      store.attachReceiver(created.sessionId, "wrong-token", new FakePeer());
      store.repair(created.sessionId, receiver);
    });

    const session = created as unknown as {
      pairToken: string;
      receiverToken: string;
      pairUrl: string;
    };
    assert.ok(!output.includes(session.pairToken), "pair token leaked");
    assert.ok(!output.includes(session.receiverToken), "receiver token leaked");
    assert.ok(!output.includes(session.pairUrl), "pair URL leaked");
    assert.ok(!output.includes("wrong-token"), "presented credential leaked");
    // The session id is safe and should be present for correlation.
    assert.ok(output.includes(session.sessionId ?? ""), "session id should be logged");
  });
});
