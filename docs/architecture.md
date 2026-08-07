# Architecture

## Shape of the system

```
┌─────────────────┐                          ┌─────────────────┐
│  Web receiver   │                          │ Phone scanner   │
│  (customer PC)  │                          │  (technician)   │
│                 │                          │                 │
│  browser tab    │                          │  PWA or app     │
└────────┬────────┘                          └────────┬────────┘
         │                                            │
         │  WSS                                       │  WSS
         │                                            │
         └──────────────────┬─────────────────────────┘
                            │
                   ┌────────▼────────┐
                   │  Relay service  │
                   │                 │
                   │  sessions in    │
                   │  memory only    │
                   └─────────────────┘
```

Both devices reach the relay over the public internet via HTTPS/WSS. They never need to
be on the same network, and never discover each other locally. This is deliberate:
retail environments routinely isolate store Wi-Fi from staff devices, and technicians
often work from mobile data.

## Phone scanner: web first, native later

The receiver side removes the install requirement from the PC, where installing is
genuinely impossible. Keeping a mandatory install on the *phone* — where it is merely
inconvenient — is the expensive half of the product and the slowest to ship.

**Phase 0 ships the phone side as a mobile web app.** Chrome on Android exposes the
native `BarcodeDetector` API, which is fast and hardware-accelerated on most modern
devices; `zxing-wasm` covers the gap elsewhere. The pairing QR is a plain URL, so the
phone's built-in camera app can open the scanner with no install at all.

**Phase 1 adds a native Android app** for people who scan all day: faster cold start,
better low-light and small-barcode performance via ML Kit, reliable haptics, no browser
chrome. It registers an intent filter on the same pairing URL, so *the same QR code
works for both* — installed users get the app, everyone else gets the web scanner. No
fork in the pairing flow, no second QR format.

Practical implication: the QR must always encode an `https://` URL that renders a usable
scanner page. Never a custom scheme like `scanner://`.

## Technology choices

| Piece | Choice | Why |
| --- | --- | --- |
| Relay | TypeScript, Node, Fastify + `ws` | Shares protocol types with both web clients; one language for the whole MVP |
| Receiver | Vanilla TS + Vite, no framework | The page has ~5 states. A framework is more bytes than logic, and cold-load speed on a fresh PC matters |
| Phone scanner (web) | Same stack, separate entry point | Shares the protocol client and WS reconnect logic verbatim |
| QR rendering | Client-side, e.g. `qrcode` | The pairing secret must never be rendered server-side into an image URL |
| Barcode decode (web) | `BarcodeDetector`, `zxing-wasm` fallback | Native path is dramatically faster where available |
| Barcode decode (native) | CameraX + ML Kit barcode scanning | Best-in-class on Android, on-device, no network |
| Android app | Kotlin, Jetpack Compose | Phase 1 |

A shared `packages/protocol` holds message types, error codes, and limits, imported by
relay, receiver, and web scanner. The Android app mirrors them by hand — the surface is
small enough that codegen is not worth it.

### Suggested layout

```
packages/
  protocol/     shared message types, error codes, limits
  relay/        Fastify + ws server
  receiver/     PC-side web app
  scanner-web/  phone-side web app
android/        Phase 1 native app
docs/
```

## Session storage

Sessions live in a single process's memory: a `Map<sessionId, Session>` with a sweep
timer. No database, no Redis, no disk. This is not a shortcut to be fixed later — it is
the retention policy from [security.md](security.md) expressed as an architecture.

Scan values are held only for the instant it takes to forward them. If the receiver is
momentarily disconnected, a scan may be buffered briefly (see
[protocol.md](protocol.md#delivery-and-buffering)); the buffer is bounded and in memory.

**Scaling note, for when it matters and not before:** a single small instance handles
thousands of concurrent sessions, since each is two sockets and a few hundred bytes.
If a second instance is ever needed, the options are sticky routing by `sessionId` at
the load balancer, or a Redis pub/sub fan-out. Do not build either now.

## Deployment

- One Node process behind TLS termination.
- WebSocket upgrade must be allowed through the proxy, with an idle timeout **longer**
  than the application heartbeat interval (25s). Misconfigured proxy timeouts are the
  most common cause of phantom disconnects in this kind of service.
- `X-Robots-Tag: noindex, nofollow` on every response, plus a blanket-disallow
  `robots.txt`. Receiver pages must not be discoverable.
- Health endpoint `GET /healthz` returning session count only — never session contents.

## Connection resilience

Both clients use the same reconnect strategy: exponential backoff with jitter, capped at
~5s, retrying indefinitely while the session is believed valid.

- The **receiver** stores `{sessionId, receiverToken}` in `sessionStorage`, so a tab
  refresh or a browser crash rejoins the same session rather than orphaning the phone.
  `sessionStorage` and not `localStorage`: the credential dies with the tab, which is the
  intended lifetime.
- The **scanner** holds its `scannerToken` in memory, plus `sessionStorage` on web, so a
  brief signal loss or a screen-lock does not force re-pairing.

A dropped connection shows `Reconnecting…` on both ends. Users should not normally need
to re-pair after a network blip.

## Abuse limits

The relay is an unauthenticated public pipe, so it needs hard caps from day one. See
[protocol.md](protocol.md#limits) for the concrete numbers. Enforce them in the relay
itself, not only at the edge, so self-hosted deployments inherit them.
