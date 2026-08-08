# Protocol

Wire contract between the receiver, the scanner, and the relay. Shared types live in
`packages/protocol`.

## Identifiers and secrets

| Name | Entropy | Held by | Purpose |
| --- | --- | --- | --- |
| `sessionId` | 128-bit, base64url | relay, both clients | Opaque handle. Safe to log. Grants nothing on its own. |
| `receiverToken` | 256-bit, base64url | relay, receiver | Authorises the receiver socket. Never leaves the PC. |
| `pairToken` | 256-bit, base64url | relay, encoded in QR | Single use. Consumed when a scanner joins. |
| `scannerToken` | 256-bit, base64url | relay, scanner | Issued on successful pairing. Authorises scanner reconnects. |

All secrets come from a CSPRNG. `sessionId` is deliberately separated from the secrets so
that logs, metrics, and support conversations can reference a session without ever
touching a credential.

## HTTP

### `POST /api/session`

Creates a session. No body, no auth.

```json
{
  "sessionId":     "0hK2…",
  "receiverToken": "9fQx…",
  "pairToken":     "Lm4v…",
  "pairUrl":       "https://scanner.vardir.no/p#s=0hK2…&t=Lm4v…",
  "expiresAt":     "2026-08-07T20:31:00Z",
  "wsUrl":         "wss://scanner.vardir.no/ws"
}
```

### The pairing URL

```
https://scanner.vardir.no/p#s=<sessionId>&t=<pairToken>
```

The credentials sit in the **URL fragment**, which browsers never transmit to the server.
The secret therefore cannot appear in access logs, `Referer` headers, or proxy logs — not
even by accident, and not even on the request that opens the scanner page. This is the
single highest-value detail in the protocol; do not move these into the query string for
convenience.

The URL doubles as the app deep link. An installed Android app claims it via intent
filter; everyone else lands on the web scanner. One QR, both paths.

### `GET /healthz`

`{"ok": true, "sessions": 42}`. Counts only.

## WebSocket

Connect to `wsUrl` with **no credentials in the URL**. Authenticate in the first frame.

All frames are JSON objects with a `type` field.

### Handshake

Client → relay, first frame, within 5 seconds of connecting or the socket is closed:

```json
{ "type": "hello", "role": "receiver", "sessionId": "0hK2…", "token": "9fQx…" }
```

`role` is `"receiver"` or `"scanner"`. A scanner pairing for the first time sends its
`pairToken`; on reconnect it sends the `scannerToken` it was issued.

Relay → client on success:

```json
{
  "type": "hello_ok",
  "role": "scanner",
  "scannerToken": "Tz8p…",
  "expiresAt": "2026-08-07T20:31:00Z",
  "peerConnected": true
}
```

`scannerToken` is present only on the frame that completes first-time pairing. Consuming
a `pairToken` invalidates it immediately — a second phone scanning the same QR is
rejected with `already_paired`.

### Relay → receiver

| Type | Payload | Meaning |
| --- | --- | --- |
| `scanner_connected` | `{ label? }` | A scanner joined. `label` is an optional, user-supplied or device-model string. |
| `scanner_disconnected` | `{ reason }` | Scanner socket dropped. Session stays alive pending reconnect. |
| `scan` | `{ id, value, format, ts }` | A decoded value. |
| `pair_token` | `{ pairToken, pairUrl, expiresAt }` | Response to `repair`. |
| `session_ended` | `{ reason }` | Terminal. |
| `error` | `{ code, message }` | See codes below. |

### Receiver → relay

| Type | Payload | Meaning |
| --- | --- | --- |
| `repair` | — | Invalidate any existing pairing and issue a fresh `pairToken`. Used for "Generate new code" and "Pair another phone". Disconnects the current scanner. |
| `end_session` | — | Destroy the session now. |

### Scanner → relay

| Type | Payload | Meaning |
| --- | --- | --- |
| `scan` | `{ id, value, format, ts }` | `id` is a client-generated UUID for ack correlation and idempotency. |
| `leave` | — | Graceful disconnect; does not end the session. |

### `format`

A canonical symbology name (`CODE_128`, `QR_CODE`, `DATA_MATRIX`, …), or the reserved
value `OCR_TEXT` for a line the user captured as printed text rather than decoded from a
barcode. `OCR_FORMAT` in `packages/protocol` is the source of truth; no symbology
normalises to it.

The distinction is worth a wire field because the two are not equally trustworthy: a
decode is exact, a transcription was read off a camera frame and confirmed by a human.
The receiver shows it in the caption beside the value. Both are otherwise handled
identically — same limits, same buffering, same acks, and the relay does not treat one
differently from the other.

### Relay → scanner

| Type | Payload | Meaning |
| --- | --- | --- |
| `scan_ack` | `{ id }` | Delivered to the receiver, or buffered. The phone shows success only on ack. |
| `receiver_disconnected` | `{}` | Receiver dropped; scans will buffer. |
| `receiver_connected` | `{}` | Receiver returned. |
| `session_ended` | `{ reason }` | Terminal. |
| `error` | `{ code, message }` | |

### Heartbeat

WebSocket ping/pong every 25 seconds, initiated by the relay. Three missed pongs closes
the socket. The interval must stay below any proxy idle timeout in front of the relay.

## Delivery and buffering

The phone must not report success for a scan the PC never received.

- A `scan` is acked once handed to the receiver socket, or once buffered.
- If the receiver is disconnected, up to **10** scans buffer in memory for up to
  **60 seconds**, then drop. Buffered scans flush in order on receiver reconnect.
- If the buffer is full, the relay replies `error` with `receiver_unavailable` rather
  than acking, and the phone shows an explicit failure. Silent loss is not acceptable
  when the value is a product key.
- `id` makes retries idempotent: a receiver that sees a duplicate `id` ignores it.

## Session lifecycle

```
POST /api/session
      │
      ▼
  created ──── receiver connects ────► waiting
                                          │
                            scanner pairs │
                                          ▼
                                       paired ◄──┐
                                          │      │ reconnects
                                          ├──────┘
                                          │
          end_session / expiry / idle ────┤
                                          ▼
                                       ended  (state destroyed)
```

- **Idle timeout:** 20 minutes with no traffic.
- **Absolute lifetime:** 60 minutes regardless of activity.
- **Pairing token TTL:** 10 minutes, or until consumed.
- **Unclaimed session:** destroyed after 2 minutes if no receiver ever connects.
- **On end:** both sockets closed with `session_ended`, all tokens invalidated, all state
  removed from memory. There is nothing to delete later because nothing was written.

Closing the browser tab drops the receiver socket. That does *not* immediately end the
session — the tab may be reconnecting — but the idle timer then runs it out.

## Limits

Enforced in the relay, not only at the edge.

| Limit | Value |
| --- | --- |
| Scan value size | 4 KiB |
| Any frame size | 16 KiB |
| Scans per session | 20 per 10 seconds, burst 30 |
| Sockets per session | 1 receiver + 1 scanner |
| Session creations per IP | 30 per hour |
| Total concurrent sessions | Configurable cap; reject with 503 |
| Handshake deadline | 5 seconds after connect |

Exceeding a rate limit yields `error` `rate_limited` and, on repeat, socket closure.

## Error codes

| Code | Meaning |
| --- | --- |
| `invalid_session` | Unknown `sessionId`. Deliberately indistinguishable from an expired one. |
| `invalid_token` | Token does not match the role. |
| `session_expired` | Session existed and has ended. |
| `already_paired` | A scanner already holds this session; `pairToken` was consumed. |
| `receiver_unavailable` | Receiver disconnected and the buffer is full. |
| `rate_limited` | Limit exceeded. |
| `payload_too_large` | Frame or value over limit. |
| `protocol_error` | Malformed frame or handshake timeout. |

Error messages are generic strings. They must never echo the offending payload.
