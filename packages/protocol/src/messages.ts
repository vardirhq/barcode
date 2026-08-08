/**
 * WebSocket message contract. Source of truth for relay, receiver and scanner-web.
 * The Android app mirrors these by hand. See docs/protocol.md.
 */

export type Role = "receiver" | "scanner";

export type ErrorCode =
  /** Unknown sessionId. Deliberately indistinguishable from an expired one. */
  | "invalid_session"
  /** Token does not match the role. */
  | "invalid_token"
  /** Session existed and has ended. */
  | "session_expired"
  /** A scanner already holds this session; the pairToken was consumed. */
  | "already_paired"
  /** Receiver is gone and the buffer is full. The scan was NOT accepted. */
  | "receiver_unavailable"
  | "rate_limited"
  | "payload_too_large"
  | "protocol_error"
  | "server_error";

export type SessionEndReason =
  | "ended_by_receiver"
  | "expired"
  | "idle"
  | "replaced"
  | "server_shutdown";

export type DisconnectReason = "closed" | "replaced" | "error";

/** Response body of POST /api/session. */
export interface CreateSessionResponse {
  sessionId: string;
  receiverToken: string;
  pairToken: string;
  /** Secrets ride in the URL fragment so they never reach a server log or Referer. */
  pairUrl: string;
  expiresAt: string;
  wsUrl: string;
}

/* ------------------------------------------------------------------ */
/* Client -> relay                                                     */
/* ------------------------------------------------------------------ */

/** First frame on every socket. `token` is a pairToken for first-time pairing. */
export interface HelloMessage {
  type: "hello";
  role: Role;
  sessionId: string;
  token: string;
  /** Optional, scanner-only, user-visible device label. */
  label?: string;
}

/**
 * `format` for a value the user captured as printed text rather than decoded
 * from a symbology.
 *
 * Reserved: no barcode format normalises to it, so a receiver can always tell a
 * transcription apart from a decode. That distinction is the point — a decode is
 * exact, a transcription was read off a camera frame and confirmed by a human.
 * See docs/product-overview.md#text-capture-ocr.
 */
export const OCR_FORMAT = "OCR_TEXT";

export interface ScanMessage {
  type: "scan";
  /** Client-generated UUID. Correlates the ack and makes retries idempotent. */
  id: string;
  value: string;
  /** A canonical symbology name, or `OCR_FORMAT` for captured text. */
  format: string;
  ts: string;
}

/** Invalidate the current pairing and issue a fresh token. Receiver only. */
export interface RepairMessage {
  type: "repair";
}

/** Destroy the session now. Receiver only. */
export interface EndSessionMessage {
  type: "end_session";
}

/** Graceful scanner disconnect. Does not end the session. */
export interface LeaveMessage {
  type: "leave";
}

export type ClientMessage =
  | HelloMessage
  | ScanMessage
  | RepairMessage
  | EndSessionMessage
  | LeaveMessage;

/* ------------------------------------------------------------------ */
/* Relay -> client                                                     */
/* ------------------------------------------------------------------ */

export interface HelloOkMessage {
  type: "hello_ok";
  role: Role;
  /** Present only on the frame that completes first-time pairing. */
  scannerToken?: string;
  expiresAt: string;
  peerConnected: boolean;
}

export interface ScannerConnectedMessage {
  type: "scanner_connected";
  label?: string;
}

export interface ScannerDisconnectedMessage {
  type: "scanner_disconnected";
  reason: DisconnectReason;
}

export interface ReceiverConnectedMessage {
  type: "receiver_connected";
}

export interface ReceiverDisconnectedMessage {
  type: "receiver_disconnected";
}

/** Relayed scan, receiver-bound. Same shape as the scanner sent. */
export interface ScanDeliveryMessage {
  type: "scan";
  id: string;
  value: string;
  format: string;
  ts: string;
}

/** Delivered to the receiver, or buffered. The phone shows success only on this. */
export interface ScanAckMessage {
  type: "scan_ack";
  id: string;
}

export interface PairTokenMessage {
  type: "pair_token";
  pairToken: string;
  pairUrl: string;
  expiresAt: string;
}

export interface SessionEndedMessage {
  type: "session_ended";
  reason: SessionEndReason;
}

/** Generic by construction: messages must never echo the offending payload. */
export interface ErrorMessage {
  type: "error";
  code: ErrorCode;
  message: string;
  /** Correlates a rejection with the scan that caused it, when applicable. */
  id?: string;
}

export type ServerMessage =
  | HelloOkMessage
  | ScannerConnectedMessage
  | ScannerDisconnectedMessage
  | ReceiverConnectedMessage
  | ReceiverDisconnectedMessage
  | ScanDeliveryMessage
  | ScanAckMessage
  | PairTokenMessage
  | SessionEndedMessage
  | ErrorMessage;
