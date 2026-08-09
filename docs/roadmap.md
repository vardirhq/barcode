# Scope and Roadmap

## Phase 0 — prove the workflow

End-to-end, both sides on the web. The goal is a working product in front of a real
technician as fast as possible, not a finished one.

**Relay**
- Create sessions
- Authenticate pairing and reconnect tokens
- Maintain in-memory WebSocket rooms
- Relay scans with acks
- Handle reconnects on both sides
- Expire idle and absolute-lifetime sessions
- Enforce the caps in [protocol.md](protocol.md#limits)
- Persist nothing

**Receiver**
- Create session on load, render pairing QR
- WebSocket connection with reconnect
- Connection status
- Latest scan, prominent and auto-selected
- Copy, Clear, Copy & clear
- Backgrounded-tab signalling (title, favicon) and copy-on-focus-regain
- Last five scans, in memory
- End session, Pair another phone

**Phone scanner (web)**
- Open from the pairing URL, join the session
- Camera scanning via `BarcodeDetector` with `zxing-wasm` fallback
- Auto-send on decode
- Haptic and visual success, gated on `scan_ack`
- Duplicate suppression
- Reconnect, leave session

That is the whole of version one.

## Phase 1 — native Android

Justified once the workflow has proven itself with real users.

- Kotlin, Jetpack Compose, CameraX + ML Kit
- Intent filter on the pairing URL, so the same QR serves app and web users
- Faster cold start; camera ready on launch
- Better low-light and small-barcode decoding
- Reliable haptics, flashlight toggle
- Persistent preferences: sound, vibration, auto-send, flashlight, enabled formats — but
  never sessions or scan content

## Phase 0.1 — text capture

OCR was on the out-of-scope list below until it shipped. It is the one item that moved,
and the reason is that it does not pull against the single job — it *is* the single job
applied to a label with no barcode on it. A technician holding a chassis sticker or a
router's Wi-Fi card is in exactly the situation the product exists for, and telling them
to type it defeats the point.

It earns its place only because it is built as a deliberate act rather than a second
scanning loop. See [Text capture](product-overview.md#text-capture-ocr) for the shape and
[the UI spec](ui-spec.md#capture-modes) for the states.

- Explicit mode switch; codes stay the default and are untouched
- Photograph the label, mark every line found, tap the one you want
- A close second read of the tapped line; nothing auto-sends
- The line shown is byte-for-byte the value sent
- `TextDetector` where available, WASM Tesseract elsewhere, both on-device
- Format `OCR_TEXT` on the wire, so the receiver can tell a transcription from a decode

## Explicitly out of scope

Not for the MVP, and each one would pull the product away from its single job:

user accounts · permanent paired computers · cloud scan history · inventory management ·
desktop applications · browser extensions · image transfer · file transfer ·
clipboard synchronisation · device management · plugin systems · teams · analytics
dashboards · subscriptions · custom automation · public API

Two of these deserve a permanent rather than temporary ban. **Clipboard synchronisation**
and **auto-typing** would remove the human read-before-paste step that is the main
mitigation against the injection threat in [security.md](security.md#threat-model). They
are not "later" features; they are features this product should not have.

## Future extensions, if the core proves useful

**Correcting a transcription** — the clearest remaining win, and the one to do next.

Text capture deliberately ships with no edit step: a candidate is sent exactly as read, or
not at all. That is the honest default, but with the WASM engine putting the exact string
first about 40% of the time, it means a retake for what is usually a single wrong
character — and the diagnosis showed the failures really are that shallow, mostly one
confused glyph or a stray space. Tapping the wrong character and fixing it would turn a
coin-flip into a reliable tool, which no amount of further preprocessing will do: a
whitelist, the full-precision language model, greyscale normalisation, local thresholding
and multi-frame voting were all measured and none of them changed a single result.

The design question worth answering with real usage first: an edited value is no longer
something the camera read, and the receiver should probably say so rather than presenting
it as a scan.

**Text capture on the native path** — everything above is measured against the WASM engine,
because that is what a headless browser exposes. Android's `TextDetector` is ML Kit and is
expected to be substantially better on exactly this workload, so the numbers on the primary
target are probably better than the ones documented. Worth confirming on real hardware
before investing further in the WASM path.

**Panning and zooming the photo** — the picture is zoomed to the text it found, which is
enough for a label but leaves a long receipt's lines a few pixels apart. Pinch-zoom on the
photo would make picking among them comfortable rather than merely possible.

**Multi-line capture** — grab several fields at once and send them as labelled values in
the browser (Serial, Product key, …). Text capture already recognises every line on a
label and shows them together; this is the step of sending more than one.

**Scan transformations** — optional, explicit rules to strip spaces, remove line breaks,
uppercase, or remove hyphens. Always opt-in and always visible, because silently altering
a product key is worse than not offering the feature.

**Persistent technician mode** — the app remembers preferences while sessions stay
temporary. Still no account.

## Open decisions

**Name.** Recommendation: do not brand it. The URL is the product and it has to be typed
on an unfamiliar keyboard, so `scanner.vardir.no` beats ScanBridge, ScanDrop, CodeRelay,
and the rest. If a standalone identity is wanted later, the description stays the same:
*scan codes on your phone and send them instantly to any computer*.

**Session extension on activity.** Currently specified as idle timeout plus a hard
60-minute ceiling. Whether a long setup session should be extendable past the ceiling is
worth deciding with real usage rather than in advance.

**Device labels.** Sending a device model as a connection label is a small privacy cost
for a real confidence gain ("Pixel 9 • connected" confirms it is *your* phone). Currently
optional and scanner-supplied. Worth revisiting once the injection risk has been observed
in practice rather than reasoned about.
