/**
 * Wire limits and lifetimes. Enforced in the relay itself, not only at the edge,
 * so self-hosted deployments inherit them. See docs/protocol.md#limits.
 */

/** Entropy for the opaque, loggable session handle. */
export const SESSION_ID_BYTES = 16;

/** Entropy for every secret: receiverToken, pairToken, scannerToken. */
export const TOKEN_BYTES = 32;

/** Largest decoded value the relay will forward. */
export const MAX_SCAN_VALUE_BYTES = 4 * 1024;

/** Largest WebSocket frame the relay will parse. */
export const MAX_FRAME_BYTES = 16 * 1024;

/** A socket that has not sent `hello` within this window is closed. */
export const HANDSHAKE_TIMEOUT_MS = 5_000;

/** Relay-initiated heartbeat. Must stay below any proxy idle timeout in front of us. */
export const HEARTBEAT_INTERVAL_MS = 25_000;

/** Missed pongs before a socket is considered dead. */
export const HEARTBEAT_MAX_MISSED = 3;

/** No traffic for this long ends the session. */
export const SESSION_IDLE_TIMEOUT_MS = 20 * 60_000;

/** Hard ceiling on a session regardless of activity. */
export const SESSION_ABSOLUTE_LIFETIME_MS = 60 * 60_000;

/** A pairing token is dead this long after issue, or the moment it is used. */
export const PAIR_TOKEN_TTL_MS = 10 * 60_000;

/** A session nobody ever attached a receiver to is swept this quickly. */
export const UNCLAIMED_SESSION_TTL_MS = 2 * 60_000;

/** Scans held for a briefly-absent receiver. Beyond this, sends are refused, not dropped. */
export const SCAN_BUFFER_MAX = 10;
export const SCAN_BUFFER_TTL_MS = 60_000;

/** Token-bucket rate limit on inbound scans, per session. */
export const SCAN_RATE_PER_SEC = 2;
export const SCAN_RATE_BURST = 30;

/** Session creations allowed per client IP per hour. */
export const SESSION_CREATES_PER_IP_PER_HOUR = 30;

/** Total concurrent sessions before the relay sheds load with 503. */
export const MAX_CONCURRENT_SESSIONS = 10_000;

/** How often the sweeper looks for expired sessions. */
export const SWEEP_INTERVAL_MS = 10_000;
