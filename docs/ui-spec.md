# UI Specification

## Visual direction

The product should feel like a utility, not a SaaS platform. Closer to pairing a
Bluetooth device than to signing into a dashboard. The reference point is a piece of
shop-floor instrumentation: dark, legible, and honest about what it is doing.

Avoid: large gradients, marketing sections, sidebars, navigation, account avatars,
subscription UI, decorative illustrations, onboarding tours.

Principles: generous whitespace, centred content, high-contrast QR, one restrained accent
colour, unmistakable connection states, large readable scan values, subtle animation.

The phone scanner prioritises the camera. UI chrome stays minimal so the user can aim
immediately.

### Palette and type

Both roles are **dark only**. The receiver is read at a service counter beside a phone
holding a camera preview, and a white page next to that is glare. The colour scheme is
declared in the HTML shell so the first paint is never a white flash.

The ground is a warm near-black (`#0b0a09`) rather than a blue-black: under the yellow
strip lighting these rooms actually have, a cool grey page reads as broken.

One accent — violet `#8b6bff` — and it is spent on exactly two things: the pairing
affordance, and the scan value the technician came for. Using it anywhere else makes both
of them quieter. Green means delivered and nothing else. Amber means not-ready.

Two typefaces, self-hosted, split by role rather than by size:

- **Space Grotesk** for chrome — headings, buttons, prose.
- **JetBrains Mono** for anything the technician reads back — scan values, symbology
  names, the countdown, the address to type on the other machine, keycaps.

The tokens live in `packages/web/src/theme.css` and both roles import it. Fonts are
served from our own origin; see `packages/web/src/fonts/README.md` for why that is not
negotiable and how to refresh them.

The only ornament anywhere is a seven-bar barcode rhythm above the pairing heading.

---

# Web receiver

A single centred card. No navigation, no footer links beyond a small privacy note.

## State: waiting for scanner

```
        Connect your scanner

        ┌───────────────────┐
        │                   │
        │    [ QR code ]    │
        │                   │
        └───────────────────┘

  Open the scanner on your phone
      and scan this code.

      Waiting for scanner…
      ────────────────
     Session expires in 9:42
```

The countdown stays subtle: mono secondary text, with a hairline track above it that
drains as the session runs down. Muted grey, never the accent and never a warning colour
— a session ending is routine, not an alarm. The bar is decorative and `aria-hidden`; the
text beside it is what carries the meaning.

Because the relay only ever says *when* a session expires, never how long it was granted,
"full" is defined as whatever remained the first time we heard.

## State: connected

The pairing QR disappears the moment a scanner joins. It should not remain visible while
the technician works.

```
        ● Scanner connected
            Pixel 9

  Scan a barcode or QR code
        with your phone.

    [ End session ]   [ Pair another phone ]
```

The device label is optional and only shown if the scanner supplied one. The page should
feel *ready*, not empty — the connection indicator carries the weight.

Once the QR is gone the connection state **is** the heading — there is no other subject
on the page. Do not render it as a heading and again as a status line underneath; that
prints the same four words twice.

## State: scan received

The value is the primary focus of the page.

```
  LAST SCAN ──────────── CODE 128 · 2s ago

  ┌─────────────────────────────┐
  │  ABCD-EFGH-IJKL-MNOP        │
  └─────────────────────────────┘

     [ Copy ]   [ Copy & clear ]   [ Clear ]

  ── Recent ──────────────────────
   1  782451009283            copy
   2  https://example.com/…   copy
   3  SN-99120X               copy
```

- The caption carries the symbology and how long ago the scan landed, so two similar
  codes in a row can be told apart without reading the value character by character. The
  age is coarse on purpose — one unit, `just now` under five seconds.
- The value frame is the only element on the page wearing the accent three ways: edge,
  glow, and a bar down the left. It is the reason the page exists.
- The auto-selection is styled deliberately, since that selection is the primary copy
  affordance and must not look like a stray drag.
- Monospace, large. Long values wrap gracefully rather than shrinking.
- Recent list holds the last five scans of the session, memory only, gone when the
  session ends.
- No permanent history, no cloud history page.

## The focus problem

This is the most important interaction detail in the product, and it is easy to miss
until late.

When a scan arrives, the technician is looking at the **activation form**, not the
receiver tab. The browser tab is in the background. The Clipboard API refuses to write
when the document does not have focus, so "scan and it's on your clipboard" cannot work
the way one would want.

Design for the real flow instead:

1. **Scan arrives while the tab is backgrounded.** Render it and signal out-of-band:
   prefix the document title (`● ABCD-… — Scanner`), swap the favicon to an active state,
   and optionally fire a Notification if the user has granted permission. Never make
   Notification permission a prerequisite; it is an enhancement.
2. **Auto-select the value.** Put it in a focused, readonly, selected field so the
   browser's own `Ctrl+C` copies it. Do not rebind `Ctrl+C` — competing with the native
   copy shortcut over an existing selection is a fight you lose.
3. **Attempt a clipboard write on focus-regain.** When the tab becomes visible and
   focused and a scan arrived while it was away, try `navigator.clipboard.writeText()`
   once. When it succeeds the technician clicks back to their form and pastes with nothing
   in between. When it fails — permission, policy, browser quirk — the selected text and
   the Copy button are already there, and nothing looks broken.

The realistic best case is: scan → click browser tab → click form → paste. Three
interactions, none of them typing. Design toward that rather than an auto-copy that
cannot be delivered reliably.

## Keyboard shortcuts

Enhancements, never the only path to an action.

| Key | Action |
| --- | --- |
| `Ctrl/Cmd + C` | Native copy of the auto-selected value. Not rebound. |
| `Delete` / `Backspace` | Clear the latest scan |
| `Esc` | Dismiss status / clear selection |
| `1`–`5` | Select a recent scan (which then copies with the native shortcut) |

## Copy feedback

The Copy button flips to **Copied** with a brief check, then returns after ~1.5s. Also
announce via an `aria-live` region — the change must not be colour-only.

## Failure states

**Pairing QR expired**
```
This code has expired
   [ Generate new code ]
```

**Scanner disconnected**
```
● Scanner disconnected
  Waiting for reconnection…
  [ Pair another phone ]
```

**Internet unavailable**
```
Connection lost
Check the internet connection on this computer.
```

Each failure names the problem and offers exactly one obvious next action.

## Accessibility

- Connection state conveyed by icon and text, never colour alone.
- Scan values in an `aria-live="polite"` region so screen readers announce arrivals.
- Visible focus rings; full keyboard operability.
- Respect `prefers-reduced-motion` — success animations become instant state changes.
- QR rendered with an accessible text alternative describing what to do, not the encoded
  URL.

---

# Phone scanner

## Start / pairing

Opening the scanner goes straight to the camera. No splash, no menu.

```
  ┌─────────────────────────┐
  │                         │
  │    [ camera preview ]   │
  │      ┌─────────┐        │
  │      │         │        │
  │      └─────────┘        │
  │                         │
  │   Scan computer QR      │
  │                         │
  │   Enter code manually   │  ← small, secondary
  └─────────────────────────┘
```

On detecting a valid pairing QR: validate, connect, show a clear success state, vibrate,
and switch straight into scanning mode. No confirmation dialog unless the code is invalid
or suspicious.

## Scanning

```
  ┌─────────────────────────┐
  │  ● Computer connected   14 scans │
  ├─────────────────────────┤
  │       ┌         ┐       │
  │    [ camera preview ]   │
  │       └         ┘       │
  │                         │
  ├─────────────────────────┤
  │ Point at a barcode      │
  │            [ 🔦 ]  [ ⋮ ]│
  └─────────────────────────┘
```

Scanning should work across most of the frame; any guide rectangle is a hint, not a
constraint. It is drawn as four corner brackets rather than a closed box, precisely so it
does not imply the code has to sit inside it. A line sweeps the guide while the decoder is
sampling — which it genuinely is — and stops on a hit so it never overlaps the success
flash.

The scan counter is the number of scans this session has had **acked**, not decoded, for
the same reason the success flash is. It is a counter in memory, shown only once it is
above zero, and it dies with the page. It exists so the technician can tell at a glance
that the last few scans really landed.

On a successful scan: vibrate briefly, flash a success state, show the decoded value and
its recognised category, send, then return to ready. Optimise for repeated scans — the
user must never navigate a menu between two barcodes.

## Send behaviour

Default is **scan → send automatically**. No Send button in the common path.

An optional **Confirm before sending** setting exists for environments where an accidental
scan matters, but automatic is the default for the support workflow.

The success indicator must reflect the `scan_ack` from the relay, not local decode. A
green flash for a value the PC never received is the worst possible lie this product could
tell.

This is a rule about colour as well as timing. Green is reserved for an acked scan, so
`Sending…` and `Ready to send` are neutral — a glance at the colour alone must never read
as delivered. On an ack the guide turns green, the frame flashes, a check mark pops in the
middle of where the user is already looking, and the panel says `Sent`; the mark is
decoration on a state the text states outright, never the only cue.

Once a value is on screen it owns the bottom panel and the aiming hint gives way to it.

## Capture modes

A quiet segmented control sits at the top of the bottom panel: **Codes** and **Text**.
Codes is the default and never has to be chosen. It does not wear the accent — that is
spent on the pairing affordance and on the value the technician came for, and a mode
switch is neither.

Text capture is for a label with no barcode on it. It is a different interaction, not the
same loop with a different engine, because a decode is exact and a transcription is a
reading. So the sweep stops — the decoder genuinely is not sampling — and nothing happens
until the user acts.

```
  ┌─────────────────────────────┐
  │  ● Computer connected  3 scans │
  ├─────────────────────────────┤
  │ ┌─────────────────────────┐ │
  │ │ BIOLA TROPISK 1500G  15%│ │   ← the photo, zoomed to its text,
  │ │ FAXE KONDI 0.33LX    15%│ │     every line found boxed and tappable
  │ │ RIFLA TRIPPEL PAPRIK 15%│ │
  │ │ MENTOS FRUKT 37.5G   15%│ │
  │ └─────────────────────────┘ │
  ├─────────────────────────────┤
  │        [ Codes | Text ]     │
  │                             │
  │  Tap the line you want      │
  │        [ New photo ]        │
  │                             │
  │  [ Light ] [ Confirm ] [ ✕ ]│
  └─────────────────────────────┘
```

### Photograph first, pick afterwards

Text capture does **not** ask the user to line anything up. Photograph the label, and the
phone marks every line it found; tap the one you want.

An earlier version put a band across the preview and read only what was inside it. It was
the wrong shape for the job. Lining a single line up inside a guide is hardest exactly
when the print is small and the phone is far away — which is when text capture is wanted
at all — and the failure was silent and total: told an image is one line when it is five,
the engine returns nothing, so a photograph of a receipt came back "No text found".

Pointing at a line on a picture is a better instruction than aiming a camera at one.

**Two passes, for two different jobs.** The first reads the whole photo at once: enough to
find the lines and mark them, not enough to trust a product key from. Tapping a line
crops it and reads it several times over at different scales — the close read that used to
be spent on a guessed-at band, now spent on the line the user actually asked for.

**A box is a promise about where text is.** Each one is drawn over the pixels it was read
from, from the same numbers that crop it, and both are re-derived whenever the viewport
changes size. A box drawn anywhere but over its own text would be worse than drawing none.

Once there is a photo it takes the whole column and is zoomed to the text it found. A
landscape frame letterboxed into a portrait viewport uses about a third of the screen and
leaves receipt lines a few pixels tall; the margins of the label do not need the space.

### Focus and zoom

**Tap the preview to focus there**, in either mode. A ring is drawn where the finger
landed, so the tap is visibly doing something even on a device that ignores the request.

This is not a nicety. Continuous autofocus hunts on a flat label with little contrast, and
for a product key the difference between focused and nearly-focused is not a harder read —
it is a different string. The camera also asks for continuous autofocus explicitly at open
rather than trusting the device default, and text capture raises the stream resolution.

**Zoom steps appear where the lens has zoom.** A phone cannot focus closer than ten or
fifteen centimetres, so filling the frame with small print by moving nearer runs out of
focus before it runs out of room. Zooming from further back is the way out. The control is
absent, not disabled, on a lens without it.

### States

The states, in order:

1. **Ready** — `Photograph the label — you pick the line afterwards`, with one primary
   **Capture** button, and zoom steps if the lens has them.
2. **Reading the label** — the preview freezes on the captured frame while the first pass
   runs, so what the user is looking at is the picture that was read.
3. **Picking** — every line found is boxed on the photo. `Tap the line you want`.
4. **Reading that line** — the tapped box stays highlighted while the close read runs.
5. **Candidates** — what the close read produced, monospace, best first, each a tap target.

   Beside each is **how many of the reads produced that exact string** — `3/3`, `1/3`.
   The line is read several times at different scales, and independent reads landing on
   the same characters is a far better guide than the engine's own confidence score,
   which it reports just as brightly for a line it got wrong. Anything short of unanimous
   is amber. Never green: green means delivered.

   It flags, it never filters or reorders away. A long random product key is both the
   string the engine is least sure of and the one the technician most needs.
6. **Read differently every time** — when no candidate was produced more than once there
   is no agreement to rank on and the list is guesswork, so the panel says so and asks for
   a closer photo of that line.
7. **Nothing found** — `No text found. Fill more of the frame with the label, tap to
   focus, and try again.`
8. **Preparing** — the first use on a browser without native text detection downloads an
   engine, with a percentage. Honest about the wait rather than a spinner over nothing.

**Tapping a candidate is the send.** There is no separate Send button in the default path
and no edit field: what is on screen is byte-for-byte what goes over the wire. `Confirm
before sending` applies here as it does to codes.

Delivery feedback is identical to a barcode scan, including the green flash gated on
`scan_ack`. The photo and its boxes stay up afterwards, so sending a second line off the
same label — or correcting a mis-tap — costs one tap, not another photograph.

If text capture cannot start at all, it says so plainly and offers **Try again**. It is
the fallback mode; a dead end in it must never look like the scanner itself has broken.

## Duplicate protection

Barcode libraries fire repeatedly while the camera stays pointed at a code. After a
successful scan, ignore the same value for 1.5 seconds, or until the code leaves the
frame — whichever comes first. Feedback must make it obvious the scan was accepted, so the
user does not re-aim thinking it failed.

This does not apply to text capture. There is no camera firing repeatedly there — a tap
is a deliberate act, so tapping the same line twice is a deliberate resend.

## Content categories

Recognition improves the phone's display only. The raw decode is always what gets sent.

| Detected | Shown as |
| --- | --- |
| `http(s)://…` | **Website** + the URL |
| `WIFI:…` | **Wi-Fi network** + the SSID |
| All digits | **Barcode** + the number |
| Grouped alphanumeric | Monospace, unmodified |
| Anything else | Monospace, unmodified |

Recognition must never slow down or interrupt scan-and-send.

On the receiver, the caption above the value carries the symbology — and `OCR TEXT` for a
captured line, so the technician reading it back knows whether a machine decoded it or a
camera read it.

## Failure states

**Invalid pairing QR** — `This is not a valid scanner session.`

**Session ended on the PC** — `Session ended. Scan another computer to continue.`

**Already paired** — `Another phone is already connected to this computer.`

**Send failed** — `Not delivered. The computer is offline.` with a retry action. Never
show success for an unacked scan.
