import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  PAIR_TOKEN_TTL_MS,
  SCAN_BUFFER_MAX,
  SCAN_BUFFER_TTL_MS,
  SCAN_RATE_BURST,
  SESSION_ABSOLUTE_LIFETIME_MS,
  SESSION_IDLE_TIMEOUT_MS,
  UNCLAIMED_SESSION_TTL_MS,
} from "@barcode/protocol";
import { SessionStore } from "../dist/sessions.js";
import { FakeClock, FakePeer, scan } from "./helpers.ts";

function makeStore(clock = new FakeClock()) {
  const store = new SessionStore({
    publicOrigin: "https://scanner.example",
    wsUrl: "wss://scanner.example/ws",
    maxSessions: 100,
    now: clock.now,
  });
  return { store, clock };
}

/** Session with a receiver and a paired scanner attached. */
function paired(clock = new FakeClock()) {
  const { store } = makeStore(clock);
  const created = store.create();
  const receiver = new FakePeer();
  const scanner = new FakePeer();

  store.attachReceiver(created.sessionId, created.receiverToken, receiver);
  const result = store.attachScanner(created.sessionId, created.pairToken, scanner, "Pixel 9");
  assert.equal(result.ok, true);

  receiver.reset();
  scanner.reset();
  return { store, clock, created, receiver, scanner };
}

describe("session creation", () => {
  it("issues distinct secrets and a fragment-carrying pair URL", () => {
    const { store } = makeStore();
    const created = store.create();

    assert.notEqual(created.receiverToken, created.pairToken);
    assert.ok(created.receiverToken.length >= 40, "token should be 256-bit");

    // The secret must sit after '#', where browsers will not transmit it.
    const [before, fragment] = created.pairUrl.split("#");
    assert.ok(fragment, "pair URL must have a fragment");
    assert.ok(
      !before!.includes(created.pairToken),
      "pair token must not appear before the fragment",
    );
    assert.ok(fragment!.includes(created.pairToken));
    assert.ok(!before!.includes("?"), "no query string to leak into logs");
  });

  it("produces unique ids across sessions", () => {
    const { store } = makeStore();
    const ids = new Set(Array.from({ length: 50 }, () => store.create().sessionId));
    assert.equal(ids.size, 50);
  });
});

describe("receiver authentication", () => {
  it("accepts the receiver token and rejects anything else", () => {
    const { store } = makeStore();
    const created = store.create();

    const wrong = store.attachReceiver(created.sessionId, "not-the-token", new FakePeer());
    assert.deepEqual(wrong, { ok: false, code: "invalid_token" });

    // A receiver must not be able to attach using the pairing token.
    const usingPairToken = store.attachReceiver(
      created.sessionId,
      created.pairToken,
      new FakePeer(),
    );
    assert.equal(usingPairToken.ok, false);

    const right = store.attachReceiver(
      created.sessionId,
      created.receiverToken,
      new FakePeer(),
    );
    assert.equal(right.ok, true);
  });

  it("reports an unknown session as invalid", () => {
    const { store } = makeStore();
    const result = store.attachReceiver("nope", "nope", new FakePeer());
    assert.deepEqual(result, { ok: false, code: "invalid_session" });
  });
});

describe("pairing", () => {
  it("issues a scanner token and tells the receiver", () => {
    const { store } = makeStore();
    const created = store.create();
    const receiver = new FakePeer();
    store.attachReceiver(created.sessionId, created.receiverToken, receiver);

    const scanner = new FakePeer();
    const result = store.attachScanner(
      created.sessionId,
      created.pairToken,
      scanner,
      "Pixel 9",
    );

    assert.equal(result.ok, true);
    assert.ok(result.ok && result.scannerToken, "pairing must issue a scanner token");
    assert.ok(result.ok && result.scannerToken !== created.pairToken);

    const connected = receiver.ofType("scanner_connected");
    assert.equal(connected.length, 1);
    assert.equal(connected[0]!.label, "Pixel 9");
  });

  it("burns the pairing token so a second phone cannot join", () => {
    const { store, created } = paired();

    const second = store.attachScanner(
      created.sessionId,
      created.pairToken,
      new FakePeer(),
      undefined,
    );
    assert.deepEqual(second, { ok: false, code: "already_paired" });
  });

  it("refuses an expired pairing token", () => {
    const clock = new FakeClock();
    const { store } = makeStore(clock);
    const created = store.create();
    store.attachReceiver(created.sessionId, created.receiverToken, new FakePeer());

    clock.advance(PAIR_TOKEN_TTL_MS + 1);

    const result = store.attachScanner(
      created.sessionId,
      created.pairToken,
      new FakePeer(),
      undefined,
    );
    assert.deepEqual(result, { ok: false, code: "invalid_token" });
  });

  it("lets the scanner reconnect with its issued token", () => {
    const { store } = makeStore();
    const created = store.create();
    store.attachReceiver(created.sessionId, created.receiverToken, new FakePeer());

    const first = store.attachScanner(
      created.sessionId,
      created.pairToken,
      new FakePeer(),
      undefined,
    );
    assert.ok(first.ok && first.scannerToken);
    const scannerToken = first.ok ? first.scannerToken! : "";

    const again = store.attachScanner(
      created.sessionId,
      scannerToken,
      new FakePeer(),
      undefined,
    );
    assert.equal(again.ok, true);
    // A reconnect reuses the existing credential rather than minting a new one.
    assert.equal(again.ok && again.scannerToken, undefined);
  });

  it("closes the stale socket when a scanner reconnects", () => {
    const { store } = makeStore();
    const created = store.create();
    store.attachReceiver(created.sessionId, created.receiverToken, new FakePeer());

    const original = new FakePeer();
    const first = store.attachScanner(
      created.sessionId,
      created.pairToken,
      original,
      undefined,
    );
    const scannerToken = first.ok ? first.scannerToken! : "";

    // A phone that lost signal reconnects; the dead socket has not noticed yet.
    store.attachScanner(created.sessionId, scannerToken, new FakePeer(), undefined);
    assert.equal(original.closed, true, "stale scanner socket should be closed");
  });
});

describe("scan relay", () => {
  it("delivers a scan to the receiver unchanged", () => {
    const { store, created, receiver, scanner } = paired();
    const value = "ABCD-EFGH-IJKL-MNOP";

    const result = store.submitScan(created.sessionId, scanner, scan(value));
    assert.deepEqual(result, { ok: true, delivered: true });

    const delivered = receiver.ofType("scan");
    assert.equal(delivered.length, 1);
    // Raw decode, byte for byte. No trimming, no case change.
    assert.equal(delivered[0]!.value, value);
  });

  it("rejects a scan from a peer that is not the paired scanner", () => {
    const { store, created } = paired();
    const impostor = new FakePeer();
    const result = store.submitScan(created.sessionId, impostor, scan("X"));
    assert.deepEqual(result, { ok: false, code: "invalid_token" });
  });

  it("buffers while the receiver is away and flushes in order", () => {
    const { store, created, receiver, scanner } = paired();
    store.detach(created.sessionId, "receiver", receiver);

    const first = store.submitScan(created.sessionId, scanner, scan("FIRST"));
    const second = store.submitScan(created.sessionId, scanner, scan("SECOND"));
    assert.deepEqual(first, { ok: true, delivered: false });
    assert.deepEqual(second, { ok: true, delivered: false });

    const rejoined = new FakePeer();
    store.attachReceiver(created.sessionId, created.receiverToken, rejoined);
    store.flushPendingScans(created.sessionId, rejoined);

    const values = rejoined.ofType("scan").map((m) => m.value);
    assert.deepEqual(values, ["FIRST", "SECOND"]);
  });

  it("refuses rather than silently dropping once the buffer is full", () => {
    const { store, created, receiver, scanner } = paired();
    store.detach(created.sessionId, "receiver", receiver);

    for (let i = 0; i < SCAN_BUFFER_MAX; i += 1) {
      assert.equal(store.submitScan(created.sessionId, scanner, scan(`V${i}`)).ok, true);
    }

    // The phone must learn this scan did not land, not see a green tick.
    const overflow = store.submitScan(created.sessionId, scanner, scan("LOST"));
    assert.deepEqual(overflow, { ok: false, code: "receiver_unavailable" });
  });

  it("drops buffered scans once they go stale", () => {
    const clock = new FakeClock();
    const { store, created, receiver, scanner } = paired(clock);
    store.detach(created.sessionId, "receiver", receiver);

    store.submitScan(created.sessionId, scanner, scan("STALE"));
    clock.advance(SCAN_BUFFER_TTL_MS + 1);

    const rejoined = new FakePeer();
    store.attachReceiver(created.sessionId, created.receiverToken, rejoined);
    store.flushPendingScans(created.sessionId, rejoined);
    assert.equal(rejoined.ofType("scan").length, 0);
  });

  it("rate limits a flood of scans", () => {
    const { store, created, scanner } = paired();

    let accepted = 0;
    for (let i = 0; i < SCAN_RATE_BURST + 20; i += 1) {
      if (store.submitScan(created.sessionId, scanner, scan(`V${i}`)).ok) accepted += 1;
    }

    assert.ok(accepted <= SCAN_RATE_BURST + 1, `accepted ${accepted}`);
    const blocked = store.submitScan(created.sessionId, scanner, scan("BLOCKED"));
    assert.deepEqual(blocked, { ok: false, code: "rate_limited" });
  });
});

describe("re-pairing", () => {
  it("evicts the current scanner and invalidates its token", () => {
    const { store, created, receiver, scanner } = paired();
    const firstScannerToken = store.attachScanner(
      created.sessionId,
      created.pairToken,
      new FakePeer(),
      undefined,
    );
    void firstScannerToken;

    const result = store.repair(created.sessionId, receiver);
    assert.equal(result.ok, true);

    assert.ok(scanner.ofType("session_ended").length === 1);
    assert.equal(scanner.ofType("session_ended")[0]!.reason, "replaced");
    assert.equal(scanner.closed, true);

    const issued = receiver.ofType("pair_token");
    assert.equal(issued.length, 1);
    assert.notEqual(issued[0]!.pairToken, created.pairToken);
  });

  it("only the receiver may re-pair", () => {
    const { store, created, scanner } = paired();
    const result = store.repair(created.sessionId, scanner);
    assert.deepEqual(result, { ok: false, code: "invalid_token" });
  });

  it("accepts a new phone on the reissued token", () => {
    const { store, created, receiver } = paired();
    store.repair(created.sessionId, receiver);
    const reissued = receiver.ofType("pair_token")[0]!;

    const replacement = store.attachScanner(
      created.sessionId,
      reissued.pairToken,
      new FakePeer(),
      undefined,
    );
    assert.equal(replacement.ok, true);
  });
});

describe("lifecycle", () => {
  it("tells both peers when the receiver ends the session", () => {
    const { store, created, receiver, scanner } = paired();
    store.end(created.sessionId, "ended_by_receiver");

    for (const peer of [receiver, scanner]) {
      assert.equal(peer.ofType("session_ended").length, 1);
      assert.equal(peer.closed, true);
    }
    assert.equal(store.size, 0);
  });

  it("expires an idle session", () => {
    const clock = new FakeClock();
    const { store, receiver } = paired(clock);

    clock.advance(SESSION_IDLE_TIMEOUT_MS + 1);
    assert.equal(store.sweep(), 1);
    assert.equal(receiver.ofType("session_ended")[0]!.reason, "idle");
  });

  it("keeps an active session alive past the idle window", () => {
    const clock = new FakeClock();
    const { store, created, scanner } = paired(clock);

    // Two near-idle stretches, staying comfortably inside the absolute ceiling:
    // activity must reset the idle timer, or a slow setup job would be cut off.
    for (let i = 0; i < 2; i += 1) {
      clock.advance(SESSION_IDLE_TIMEOUT_MS - 1000);
      store.submitScan(created.sessionId, scanner, scan(`V${i}`));
      assert.equal(store.sweep(), 0);
    }
    assert.equal(store.size, 1);
  });

  it("enforces the absolute lifetime even on a busy session", () => {
    const clock = new FakeClock();
    const { store, created, scanner } = paired(clock);

    // Keep it busy right up to the ceiling; it must still be cut off.
    for (let i = 0; i < 20; i += 1) {
      clock.advance(SESSION_ABSOLUTE_LIFETIME_MS / 10);
      store.submitScan(created.sessionId, scanner, scan(`V${i}`));
      store.sweep();
    }
    assert.equal(store.size, 0);
  });

  it("sweeps a session no receiver ever claimed", () => {
    const clock = new FakeClock();
    const { store } = makeStore(clock);
    store.create();

    clock.advance(UNCLAIMED_SESSION_TTL_MS + 1);
    assert.equal(store.sweep(), 1);
    assert.equal(store.size, 0);
  });

  it("treats an expired session as unknown rather than expired-and-known", () => {
    const clock = new FakeClock();
    const { store, created } = paired(clock);
    clock.advance(SESSION_ABSOLUTE_LIFETIME_MS + 1);

    const result = store.attachReceiver(
      created.sessionId,
      created.receiverToken,
      new FakePeer(),
    );
    // Same code an unknown id gets: an outsider cannot tell the two apart.
    assert.deepEqual(result, { ok: false, code: "invalid_session" });
  });

  it("ignores a detach from a socket that was already replaced", () => {
    const { store, created, receiver, scanner } = paired();
    const replacement = new FakePeer();
    store.attachReceiver(created.sessionId, created.receiverToken, replacement);
    replacement.reset();

    // The old socket closes late. The live receiver must survive it, otherwise a
    // tab refresh would silently start dropping scans into the buffer.
    store.detach(created.sessionId, "receiver", receiver);

    const result = store.submitScan(created.sessionId, scanner, scan("STILL-LIVE"));
    assert.deepEqual(result, { ok: true, delivered: true });
    assert.equal(replacement.ofType("scan")[0]!.value, "STILL-LIVE");
  });
});
