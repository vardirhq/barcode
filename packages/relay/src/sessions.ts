import {
  buildPairUrl,
  PAIR_TOKEN_TTL_MS,
  SCAN_BUFFER_MAX,
  SCAN_BUFFER_TTL_MS,
  SCAN_RATE_BURST,
  SCAN_RATE_PER_SEC,
  SESSION_ABSOLUTE_LIFETIME_MS,
  SESSION_IDLE_TIMEOUT_MS,
  UNCLAIMED_SESSION_TTL_MS,
  type CreateSessionResponse,
  type ErrorCode,
  type ScanMessage,
  type ServerMessage,
  type SessionEndReason,
} from "@barcode/protocol";
import { log } from "./log.js";
import { TokenBucket } from "./rate-limit.js";
import { newSessionId, newToken, secretEquals } from "./tokens.js";

/**
 * A connected client, as far as the session store is concerned. Keeping the store
 * ignorant of WebSockets is what makes the lifecycle testable without sockets.
 */
export interface Peer {
  send(message: ServerMessage): void;
  close(): void;
}

interface BufferedScan {
  id: string;
  value: string;
  format: string;
  ts: string;
  bufferedAt: number;
}

interface Session {
  id: string;
  receiverToken: string;
  /** Null once consumed by a scanner, or once superseded by `repair`. */
  pairToken: string | null;
  pairTokenExpiresAt: number;
  /** Issued when pairing completes. Authorises scanner reconnects. */
  scannerToken: string | null;
  createdAt: number;
  lastActivityAt: number;
  expiresAt: number;
  receiver: Peer | null;
  scanner: Peer | null;
  receiverEverConnected: boolean;
  scannerLabel: string | undefined;
  buffer: BufferedScan[];
  scanBucket: TokenBucket;
}

export type AttachResult =
  | { ok: true; scannerToken?: string; expiresAt: string; peerConnected: boolean }
  | { ok: false; code: ErrorCode };

export type ScanResult =
  | { ok: true; delivered: boolean }
  | { ok: false; code: ErrorCode };

export interface SessionStoreOptions {
  /** Public origin used to build pairing URLs, e.g. https://scanner.vardir.no */
  publicOrigin: string;
  /** WSS endpoint handed to clients. */
  wsUrl: string;
  maxSessions: number;
  now?: () => number;
}

export class SessionStore {
  private sessions = new Map<string, Session>();
  private readonly now: () => number;

  constructor(private readonly options: SessionStoreOptions) {
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.sessions.size;
  }

  atCapacity(): boolean {
    return this.sessions.size >= this.options.maxSessions;
  }

  create(): CreateSessionResponse {
    const now = this.now();
    const id = newSessionId();
    const receiverToken = newToken();
    const pairToken = newToken();

    const session: Session = {
      id,
      receiverToken,
      pairToken,
      pairTokenExpiresAt: now + PAIR_TOKEN_TTL_MS,
      scannerToken: null,
      createdAt: now,
      lastActivityAt: now,
      expiresAt: now + SESSION_ABSOLUTE_LIFETIME_MS,
      receiver: null,
      scanner: null,
      receiverEverConnected: false,
      scannerLabel: undefined,
      buffer: [],
      scanBucket: new TokenBucket(SCAN_RATE_PER_SEC, SCAN_RATE_BURST, now),
    };
    this.sessions.set(id, session);
    log.info("session_created", { session: id, count: this.sessions.size });

    return {
      sessionId: id,
      receiverToken,
      pairToken,
      pairUrl: buildPairUrl(this.options.publicOrigin, { sessionId: id, pairToken }),
      expiresAt: new Date(session.expiresAt).toISOString(),
      wsUrl: this.options.wsUrl,
    };
  }

  /* ---------------------------------------------------------------- */
  /* Attach                                                            */
  /* ---------------------------------------------------------------- */

  attachReceiver(sessionId: string, token: string, peer: Peer): AttachResult {
    const session = this.live(sessionId);
    if (!session) return { ok: false, code: "invalid_session" };
    if (!secretEquals(token, session.receiverToken)) {
      log.warn("auth_failed", { session: sessionId, role: "receiver" });
      return { ok: false, code: "invalid_token" };
    }

    // A reconnecting tab replaces the old socket; the old one is usually already
    // dead and simply has not noticed yet.
    if (session.receiver && session.receiver !== peer) session.receiver.close();

    session.receiver = peer;
    session.receiverEverConnected = true;
    this.touch(session);
    log.info("receiver_connected", { session: sessionId });

    // Buffered scans are NOT flushed here: they must arrive after the caller has
    // sent hello_ok, or a reconnecting receiver sees a scan before it is
    // handshaked. The transport calls flushPendingScans once hello_ok is away.
    session.scanner?.send({ type: "receiver_connected" });

    return {
      ok: true,
      expiresAt: new Date(session.expiresAt).toISOString(),
      peerConnected: session.scanner !== null,
    };
  }

  attachScanner(
    sessionId: string,
    token: string,
    peer: Peer,
    label: string | undefined,
  ): AttachResult {
    const session = this.live(sessionId);
    if (!session) return { ok: false, code: "invalid_session" };

    const isReconnect = secretEquals(token, session.scannerToken);
    const pairTokenUsable =
      session.pairToken !== null && this.now() < session.pairTokenExpiresAt;
    const isFirstPairing = pairTokenUsable && secretEquals(token, session.pairToken);

    if (!isReconnect && !isFirstPairing) {
      // Reveals only that *this* session already has a scanner, which requires
      // knowing a 128-bit sessionId. Worth it: "another phone is already
      // connected" is the message the technician actually needs.
      const code: ErrorCode = session.scannerToken ? "already_paired" : "invalid_token";
      log.warn("auth_failed", { session: sessionId, role: "scanner", code });
      return { ok: false, code };
    }

    let issuedToken: string | undefined;
    if (isFirstPairing) {
      // Single use. Consuming it here is the main mitigation against a second
      // phone joining from a photographed QR. See docs/security.md#threat-model.
      session.pairToken = null;
      session.scannerToken = newToken();
      issuedToken = session.scannerToken;
    }

    if (session.scanner && session.scanner !== peer) session.scanner.close();

    session.scanner = peer;
    session.scannerLabel = label;
    this.touch(session);
    log.info(isFirstPairing ? "scanner_paired" : "scanner_reconnected", {
      session: sessionId,
    });

    session.receiver?.send({
      type: "scanner_connected",
      ...(label === undefined ? {} : { label }),
    });

    return {
      ok: true,
      ...(issuedToken === undefined ? {} : { scannerToken: issuedToken }),
      expiresAt: new Date(session.expiresAt).toISOString(),
      peerConnected: session.receiver !== null,
    };
  }

  /* ---------------------------------------------------------------- */
  /* Detach                                                            */
  /* ---------------------------------------------------------------- */

  /** Ignores stale peers, so a late close from a replaced socket is harmless. */
  detach(sessionId: string, role: "receiver" | "scanner", peer: Peer): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    if (role === "receiver" && session.receiver === peer) {
      session.receiver = null;
      log.info("receiver_disconnected", { session: sessionId });
      session.scanner?.send({ type: "receiver_disconnected" });
    } else if (role === "scanner" && session.scanner === peer) {
      session.scanner = null;
      session.scannerLabel = undefined;
      log.info("scanner_disconnected", { session: sessionId });
      session.receiver?.send({ type: "scanner_disconnected", reason: "closed" });
    }
  }

  /* ---------------------------------------------------------------- */
  /* Scans                                                             */
  /* ---------------------------------------------------------------- */

  submitScan(sessionId: string, peer: Peer, scan: ScanMessage): ScanResult {
    const session = this.live(sessionId);
    if (!session) return { ok: false, code: "invalid_session" };
    if (session.scanner !== peer) return { ok: false, code: "invalid_token" };

    const now = this.now();
    if (!session.scanBucket.tryConsume(now)) {
      log.warn("rate_limited", { session: sessionId, role: "scanner" });
      return { ok: false, code: "rate_limited" };
    }

    this.touch(session);

    // Length and format only. The value itself never reaches a log line.
    log.info("scan_received", {
      session: sessionId,
      format: scan.format,
      length: scan.value.length,
    });

    if (session.receiver) {
      session.receiver.send({
        type: "scan",
        id: scan.id,
        value: scan.value,
        format: scan.format,
        ts: scan.ts,
      });
      return { ok: true, delivered: true };
    }

    this.expireBuffer(session, now);
    if (session.buffer.length >= SCAN_BUFFER_MAX) {
      // Refusing beats silently dropping: the phone must not flash green for a
      // product key the PC will never see.
      log.warn("scan_refused", { session: sessionId, reason: "buffer_full" });
      return { ok: false, code: "receiver_unavailable" };
    }

    session.buffer.push({ ...scan, bufferedAt: now });
    log.info("scan_buffered", { session: sessionId, count: session.buffer.length });
    return { ok: true, delivered: false };
  }

  /**
   * Deliver anything buffered while the receiver was away. Called by the
   * transport immediately after hello_ok, so ordering on the wire is
   * handshake-then-scans.
   */
  flushPendingScans(sessionId: string, peer: Peer): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.receiver !== peer) return;
    this.flushBuffer(session);
  }

  private flushBuffer(session: Session): void {
    if (session.buffer.length === 0) return;
    this.expireBuffer(session, this.now());

    const pending = session.buffer;
    session.buffer = [];
    for (const scan of pending) {
      session.receiver?.send({
        type: "scan",
        id: scan.id,
        value: scan.value,
        format: scan.format,
        ts: scan.ts,
      });
    }
    if (pending.length > 0) {
      log.info("scan_buffer_flushed", { session: session.id, count: pending.length });
    }
  }

  private expireBuffer(session: Session, now: number): void {
    const before = session.buffer.length;
    session.buffer = session.buffer.filter((s) => now - s.bufferedAt < SCAN_BUFFER_TTL_MS);
    const dropped = before - session.buffer.length;
    if (dropped > 0) log.warn("scan_buffer_expired", { session: session.id, count: dropped });
  }

  /* ---------------------------------------------------------------- */
  /* Re-pairing and teardown                                           */
  /* ---------------------------------------------------------------- */

  /** Invalidate any current pairing and issue a fresh token. Receiver-driven. */
  repair(sessionId: string, peer: Peer): { ok: false; code: ErrorCode } | { ok: true } {
    const session = this.live(sessionId);
    if (!session) return { ok: false, code: "invalid_session" };
    if (session.receiver !== peer) return { ok: false, code: "invalid_token" };

    const now = this.now();
    const pairToken = newToken();
    session.pairToken = pairToken;
    session.pairTokenExpiresAt = now + PAIR_TOKEN_TTL_MS;

    // The old phone loses access immediately — that is the point of the button.
    session.scannerToken = null;
    if (session.scanner) {
      session.scanner.send({ type: "session_ended", reason: "replaced" });
      session.scanner.close();
      session.scanner = null;
      session.scannerLabel = undefined;
    }
    session.buffer = [];
    this.touch(session);
    log.info("session_repaired", { session: sessionId });

    peer.send({
      type: "pair_token",
      pairToken,
      pairUrl: buildPairUrl(this.options.publicOrigin, { sessionId, pairToken }),
      expiresAt: new Date(session.pairTokenExpiresAt).toISOString(),
    });
    return { ok: true };
  }

  end(sessionId: string, reason: SessionEndReason): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    for (const peer of [session.receiver, session.scanner]) {
      if (!peer) continue;
      peer.send({ type: "session_ended", reason });
      peer.close();
    }

    // Everything lived in memory, so dropping the entry *is* the deletion.
    session.buffer = [];
    this.sessions.delete(sessionId);
    log.info("session_ended", { session: sessionId, reason, count: this.sessions.size });
  }

  /** Called on a timer. Returns how many sessions it destroyed. */
  sweep(): number {
    const now = this.now();
    let ended = 0;

    for (const session of [...this.sessions.values()]) {
      const reason = this.expiryReason(session, now);
      if (reason) {
        this.end(session.id, reason);
        ended += 1;
      }
    }
    return ended;
  }

  shutdown(): void {
    for (const session of [...this.sessions.values()]) {
      this.end(session.id, "server_shutdown");
    }
  }

  private expiryReason(session: Session, now: number): SessionEndReason | null {
    if (now >= session.expiresAt) return "expired";
    if (now - session.lastActivityAt >= SESSION_IDLE_TIMEOUT_MS) return "idle";
    if (!session.receiverEverConnected && now - session.createdAt >= UNCLAIMED_SESSION_TTL_MS) {
      return "expired";
    }
    return null;
  }

  /** Returns the session only if it has not expired. */
  private live(sessionId: string): Session | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    if (this.expiryReason(session, this.now())) {
      this.end(session.id, "expired");
      return null;
    }
    return session;
  }

  private touch(session: Session): void {
    session.lastActivityAt = this.now();
  }
}
