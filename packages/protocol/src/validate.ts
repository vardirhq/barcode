import { MAX_SCAN_VALUE_BYTES } from "./limits.js";
import type { ClientMessage, ErrorCode, Role } from "./messages.js";

export type ParseResult =
  | { ok: true; message: ClientMessage }
  | { ok: false; code: ErrorCode };

const ROLES: readonly Role[] = ["receiver", "scanner"];

function isNonEmptyString(v: unknown, max = 512): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= max;
}

const encoder = new TextEncoder();

/** UTF-8 byte length. TextEncoder keeps this package runtime-agnostic. */
export function utf8Length(value: string): number {
  return encoder.encode(value).length;
}

/**
 * Parse and validate an inbound client frame.
 *
 * Returns only an error *code* on failure. Nothing derived from the payload
 * escapes this function, so a malformed frame cannot ride into a log line or an
 * exception message. See docs/security.md#logging-rules.
 */
export function parseClientMessage(raw: string): ParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, code: "protocol_error" };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, code: "protocol_error" };
  }

  const msg = parsed as Record<string, unknown>;

  switch (msg["type"]) {
    case "hello": {
      if (!ROLES.includes(msg["role"] as Role)) return { ok: false, code: "protocol_error" };
      if (!isNonEmptyString(msg["sessionId"], 128)) return { ok: false, code: "protocol_error" };
      if (!isNonEmptyString(msg["token"], 256)) return { ok: false, code: "protocol_error" };
      const label = msg["label"];
      if (label !== undefined && !isNonEmptyString(label, 64)) {
        return { ok: false, code: "protocol_error" };
      }
      return {
        ok: true,
        message: {
          type: "hello",
          role: msg["role"] as Role,
          sessionId: msg["sessionId"] as string,
          token: msg["token"] as string,
          ...(label === undefined ? {} : { label: label as string }),
        },
      };
    }

    case "scan": {
      if (!isNonEmptyString(msg["id"], 64)) return { ok: false, code: "protocol_error" };
      if (typeof msg["value"] !== "string" || msg["value"].length === 0) {
        return { ok: false, code: "protocol_error" };
      }
      if (!isNonEmptyString(msg["format"], 32)) return { ok: false, code: "protocol_error" };
      if (!isNonEmptyString(msg["ts"], 32)) return { ok: false, code: "protocol_error" };
      if (utf8Length(msg["value"]) > MAX_SCAN_VALUE_BYTES) {
        return { ok: false, code: "payload_too_large" };
      }
      return {
        ok: true,
        message: {
          type: "scan",
          id: msg["id"] as string,
          value: msg["value"],
          format: msg["format"] as string,
          ts: msg["ts"] as string,
        },
      };
    }

    case "repair":
      return { ok: true, message: { type: "repair" } };

    case "end_session":
      return { ok: true, message: { type: "end_session" } };

    case "leave":
      return { ok: true, message: { type: "leave" } };

    default:
      return { ok: false, code: "protocol_error" };
  }
}

/** Human-readable text for an error code. Static strings only — never interpolated. */
export function errorText(code: ErrorCode): string {
  switch (code) {
    case "invalid_session":
    case "session_expired":
      // Deliberately identical: an unauthenticated caller must not be able to
      // distinguish "never existed" from "existed and ended".
      return "This session is no longer available.";
    case "invalid_token":
      return "Invalid credentials for this session.";
    case "already_paired":
      return "Another scanner is already connected to this session.";
    case "receiver_unavailable":
      return "The computer is offline and the buffer is full.";
    case "rate_limited":
      return "Too many requests.";
    case "payload_too_large":
      return "Payload too large.";
    case "protocol_error":
      return "Malformed request.";
    case "server_error":
      return "Server error.";
  }
}
