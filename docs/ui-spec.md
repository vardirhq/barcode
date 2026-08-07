# UI Specification

## Visual direction

The product should feel like a utility, not a SaaS platform. Closer to pairing a
Bluetooth device than to signing into a dashboard.

Avoid: large gradients, marketing sections, sidebars, navigation, account avatars,
subscription UI, decorative illustrations, onboarding tours.

Principles: generous whitespace, centred content, high-contrast QR, one restrained accent
colour, unmistakable connection states, large readable scan values, subtle animation,
excellent dark mode.

The phone scanner prioritises the camera. UI chrome stays minimal so the user can aim
immediately.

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
     Session expires in 9:42
```

The countdown is subtle — secondary text, not a progress bar racing to zero.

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

## State: scan received

The value is the primary focus of the page.

```
            Last scan

  ┌─────────────────────────────┐
  │  ABCD-EFGH-IJKL-MNOP        │
  └─────────────────────────────┘

     [ Copy ]   [ Copy & clear ]   [ Clear ]

  ── Recent ──────────────────────
   1  782451009283            copy
   2  https://example.com/…   copy
   3  SN-99120X               copy
```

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
  │  ● Computer connected   │
  ├─────────────────────────┤
  │                         │
  │    [ camera preview ]   │
  │       (most of screen)  │
  │                         │
  ├─────────────────────────┤
  │ Point at a barcode      │
  │            [ 🔦 ]  [ ⋮ ]│
  └─────────────────────────┘
```

Scanning should work across most of the frame; any guide rectangle is a hint, not a
constraint.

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

## Duplicate protection

Barcode libraries fire repeatedly while the camera stays pointed at a code. After a
successful scan, ignore the same value for 1.5 seconds, or until the code leaves the
frame — whichever comes first. Feedback must make it obvious the scan was accepted, so the
user does not re-aim thinking it failed.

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

## Failure states

**Invalid pairing QR** — `This is not a valid scanner session.`

**Session ended on the PC** — `Session ended. Scan another computer to continue.`

**Already paired** — `Another phone is already connected to this computer.`

**Send failed** — `Not delivered. The computer is offline.` with a retry action. Never
show success for an unacked scan.
