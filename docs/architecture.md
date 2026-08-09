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
| Phone scanner (web) | Same app, loaded on demand | Shares the protocol client and WS reconnect logic verbatim; see [single entry point](#single-entry-point) |
| QR rendering | Client-side, e.g. `qrcode` | The pairing secret must never be rendered server-side into an image URL |
| Barcode decode (web) | `BarcodeDetector`, `zxing-wasm` fallback | Native path is dramatically faster where available |
| Text capture (web) | `TextDetector`, `tesseract.js` fallback | Same native-first shape; on Android the native path is ML Kit |
| Barcode decode (native) | CameraX + ML Kit barcode scanning | Best-in-class on Android, on-device, no network |
| Android app | Kotlin, Jetpack Compose | Phase 1 |

A shared `packages/protocol` holds message types, error codes, limits, and the role
decision, imported by the relay and the web app. The Android app mirrors them by hand —
the surface is small enough that codegen is not worth it.

### Suggested layout

```
packages/
  protocol/     shared message types, error codes, limits
  relay/        Fastify + ws server
  web/          one app for both devices, split by role at runtime
android/        Phase 1 native app
docs/
```

## Single entry point

Both devices open the same URL. Which half of the product a page becomes is decided in
the browser by `roleForUrl` (in `packages/protocol`), and the deciding signal is the
**pairing fragment — never the user agent**.

That is not squeamishness about UA sniffing; it is that "is this a phone" is the wrong
question. The right one is "is this device joining a session or starting one", and the
fragment answers it exactly. Deciding by device gets the honest cases wrong: an Android
tablet used as the receiver, a laptop with a webcam used as the scanner, a phone forced
into desktop mode.

The rules, in order:

| URL | Role |
| --- | --- |
| any path with a valid `#s=…&t=…` fragment | scanner |
| latched `scanner` role in `sessionStorage` | scanner |
| `/p` or `/p/` with no fragment | scanner, showing "need a pairing link" |
| anything else | receiver |

**The latch is load-bearing.** The scanner strips the secret out of the address bar the
instant it reads it (`history.replaceState`), so by the next reload the fragment is gone.
Without a stored role the phone would silently reappear as a receiver. It lives in
`sessionStorage`, so the role dies with the tab exactly as the receiver's credential does.

**`/p` survives as the pairing-QR path.** Phase 1's Android app registers an intent
filter on the pairing URL; a filter on the site root would hijack every visit to the
origin, including someone opening the receiver on an Android tablet. So the QR keeps a
narrow path while typed visits to `/` still route correctly. The relay returns the same
`index.html` for both rather than redirecting, so nothing depends on a browser
re-applying the fragment across a 3xx — the fragment is the credential.

**The scanner is behind a dynamic import**, so the receiver never downloads the decoder.
A receiver load fetches the ~1.5 kB router plus its ~31 kB role chunk; the scanner's
chunk, the 37 kB zxing wrapper and the 1 MB WASM stay unfetched. Cold-load speed on an
unfamiliar PC is a stated goal, so this must not regress into a static import.

The text-recognition engine sits behind a second dynamic import, one level deeper, for
the same reason and more of it. A phone that has native `TextDetector` never fetches it;
a phone that does not fetches it only when the user first chooses text capture, and a
technician who only scans barcodes never pays for it at all.

## Getting a readable frame

Barcode decoding is forgiving: ZXing reads a soft 640-pixel frame, so the first version of
the camera asked for 720p and took whatever focus the device happened to be in. Reading
printed text is not forgiving — a product key that is slightly out of focus is not a
harder read, it is a *different string* — and no processing downstream recovers it.

`camera.ts` therefore owns three things the barcode path never needed:

- **Continuous autofocus, asked for explicitly** at open rather than trusting the device
  default. Some Android devices leave the lens wherever the last app parked it, which for
  a label held 15 cm away is a permanently soft picture with nothing on screen saying so.
- **Tap to focus**, in both modes. Continuous AF hunts on a flat label with little
  contrast; naming the point ends the hunt.
- **More pixels when they matter.** The preview opens at 1080p and text capture raises it
  to the sharpest mode the device offers, up to 2560 wide, because a line of small print
  is a few dozen pixels tall and every one of them is a pixel of glyph.
- **Zoom, where the lens has it.** A phone cannot focus closer than ten or fifteen
  centimetres, so filling the frame with small print by moving nearer runs out of focus
  before it runs out of room. Zooming from further back is the way out.

Every control degrades to a no-op. `advanced` constraints are advisory by spec, unsupported
keys are dropped rather than raising, and a device offering none of them still scans.

### Two passes, and why the second one repeats itself

Measured against rendered labels under camera-like conditions — soft focus, glare, a
couple of degrees of tilt, sensor noise, six strings across six conditions — one read of
the whole frame put the exact string somewhere in the list 36% of the time and *never*
first. Band plus three scales puts it first 39% of the time and in the list 50%, for about
a second of work. Two changes carried all of that, and neither is a better engine:

1. **Read one line, not the frame.** Cropping to a single line and scaling it up turns a
   40-pixel glyph into a 120-pixel one.
2. **Read it at several scales and compare.** Rescaling perturbs the engine enough that its
   mistakes stop lining up, so a string three scales agree on is almost certainly right.

Which line, though, was originally answered by asking the user to aim at a band — and that
was wrong. Told an image holds one line when it holds five, Tesseract does not return a
poor answer, it returns **nothing**; a photograph of a receipt came back "No text found".
Measured on a three-line crop: single-line mode empty, block mode all three cleanly, and
on a genuine single line the two are identical.

So the frame is read whole in block mode to find the lines and their boxes, the user taps
one, and only then is that line cropped and read closely in single-line mode. Single-line
mode is kept for the second pass because there the claim is true, and it is twice as fast
as block mode for the same accuracy.

Two things that sound obvious were measured and dropped: re-reading consecutive *camera
frames* rather than rescaling one (a steady phone on a static label produces near-identical
frames, and the engine repeats its errors exactly — accuracy went **down**), and greyscale
normalisation with local thresholding, which helped nothing and made glare worse. Tesseract
does its own binarisation and does it better. A character whitelist and the 11 MB
full-precision language model were also measured: neither changed a single result.

The most common failure was not a misread character at all — it was a space appearing
beside a hyphen with every character correct. So ranking counts reads that differ only in
whitespace as agreeing on the whitespace-free form. That is a ranking rule, not a rewrite:
both forms stay in the list, and the user picks the one they can see is right.

### The OCR assets

The WASM engine is staged into `packages/web/public/ocr/` by
`packages/web/scripts/copy-ocr-assets.mjs`, which runs from `prebuild` and `predev`. It is
generated from `node_modules` and git-ignored: about 14 MB on disk, of which a device
fetches one ~4 MB core plus the ~3 MB language model, once, cached by the browser.

Three details are load-bearing:

- **`public/`, not an import.** The engine loads its core and language model by URL from
  inside a worker, so the paths have to be stable strings that survive a hashed
  production build.
- **Our own origin, never a CDN.** The engine's defaults fetch from jsDelivr. The relay
  serves `default-src 'self'`, and a third-party request from a live scanner page would
  tell someone else that a session is in progress — the same reasoning as the self-hosted
  fonts.
- **`workerBlobURL: false`.** The default re-serves the worker from a `blob:` URL, which
  `script-src 'self'` refuses. Loaded from its path directly, the engine needs no CSP
  relaxation at all: `'wasm-unsafe-eval'` was already there for ZXing, and nothing in the
  engine reaches for `eval`.

`tesseract.js-core` and `@tesseract.js-data/eng` are devDependencies rather than runtime
ones, because nothing imports them — the copy script reads their files at build time.
That keeps ~35 MB of engine builds out of the runtime image, which installs with
`--omit=dev`.

Device type still informs *copy* in one place: someone who typed the URL on a phone lands
on the receiver, which has nothing to paste into, so a hint points them at the computer.
That is a capability query (`matchMedia`), not a user-agent test, and it changes wording
only — never the role.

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
