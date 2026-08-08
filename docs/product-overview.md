# Product Overview

## Summary

A lightweight system that turns a phone into a temporary barcode and QR-code scanner
for any computer with a web browser.

The product exists for situations where installing software on the receiving computer
is inconvenient or impossible. The primary use case is retail and technical support: a
technician setting up a customer's new computer needs to enter product keys, activation
codes, serial numbers, tracking numbers, or Wi-Fi credentials printed on packaging or
cards.

Instead of typing those values by hand, the technician opens a website on the customer's
computer, pairs their phone by scanning a QR code, and scans the target barcode. The
value appears in the customer's browser, ready to copy.

The entire interaction is temporary, fast, and disposable. No accounts, no software on
the PC, no permanent pairing between devices.

## Core promise

**Scan on your phone. Paste on any computer.**

- The computer needs only a modern browser.
- The phone is the scanner.
- The website is the temporary receiver.

## Primary use case

A technician is setting up a customer's computer and needs to enter a product key
printed on a card.

1. Opens the receiver website on the customer's PC.
2. The page immediately shows a pairing QR code.
3. Opens the scanner on their phone.
4. Scans the QR code on the PC screen.
5. The phone confirms the connection.
6. Scans the barcode containing the product key.
7. The value appears instantly in the browser.
8. Clicks **Copy**.
9. Pastes into the activation form.
10. Closes the page. The session expires.

Nothing remains on the customer's machine.

## Product philosophy

This should behave like a piece of temporary hardware, not a software platform. It is
closer to pairing a Bluetooth device or using AirDrop than to signing into a service.

It must not become:

- an inventory system
- a password manager
- a device ecosystem
- a permanent sync service
- an account-based product
- a general phone-to-PC companion

Every product decision should reinforce the single job: move scanned text from a phone
to a browser quickly and safely.

## The typed URL is a design constraint

The technician types the receiver URL on a fresh Windows install, often on an unfamiliar
keyboard, sometimes in front of a customer. The URL is the product's front door and its
entire brand surface.

Optimise for **short and unambiguous over clever**. `scanner.vardir.no` beats any
invented product name, because the name is a thing to be typed, not a thing to be
marketed. Avoid hyphens, avoid characters that differ across keyboard layouts, keep the
path empty.

## Components

### 1. Web receiver

The page opened on the computer that needs to receive scans. No installation. Opening
the page immediately creates a temporary session.

Displays the pairing QR, session status, brief instructions, connection state, and
received scans. Must work on completely fresh Windows installations with stock browsers.

### 2. Phone scanner

The camera side. Two modes:

- **Pairing** — scan the QR displayed by the receiver. On success, transition straight
  into scanning mode.
- **Scanning** — the camera stays ready. Every successful scan is sent to the paired
  browser session. Repeated scanning requires no menu navigation.

Delivered as a mobile web app first, with a native Android app as a follow-up. See
[architecture.md](architecture.md#phone-scanner-web-first-native-later) for why.

### 3. Relay service

A small backend that establishes temporary sessions and relays scan results over
WebSockets. It is a pipe, not a store. See [protocol.md](protocol.md).

## Content handling

The scanner transmits **exactly what was encoded**. Product keys are never silently
normalised — no stripping spaces, no case changes, no removing hyphens. Silent
transformation of an activation code is worse than no product at all.

The phone may *recognise* broad categories to improve its own display (URL, numeric
barcode, Wi-Fi QR, key-like string) and label them in the UI, but the value sent over
the wire is always the raw decode.

Text capture cannot promise "exactly what was encoded", because nothing was encoded. It
promises the next best thing: exactly what the user was shown and chose. See
[Text capture](#text-capture-ocr).

## Supported code formats

At minimum: QR Code, Code 128, Code 39, EAN-13, EAN-8, UPC-A, Data Matrix. Additional
formats are enabled if the scanning library supports them reliably.

The user never selects a format beforehand.

## Text capture (OCR)

Plenty of what a technician has to type is not encoded at all: a serial number printed on
a chassis label, a Wi-Fi password on the back of a router, a product key on a card with
no barcode beside it. Those are the same job — move this text to that computer — so the
scanner reads them too.

**A decode is exact; a transcription is a reading.** Every decision here follows from
that one difference, because a wrong character in a product key is worse than no product
key.

- **Text capture is a separate mode, and codes stay the default.** The technician chooses
  it. It never takes over when a barcode fails to decode.
- **It never fires on its own.** Frame the label, capture, and the phone shows the lines
  it read. Nothing is sent until one is tapped.
- **The tap is the confirmation.** The line on screen is byte-for-byte the value sent.
  There is no normalisation step between choosing and sending, and no edit field — a
  candidate goes as read or not at all.
- **Recognition runs on the device.** The captured frame is read once, in the page, and
  dropped. No image is ever uploaded, to us or to anyone else.
- **The receiver is told which it got.** Text capture sends the format `OCR_TEXT`, so the
  value the technician reads before pasting is labelled as a transcription rather than
  passed off as a decode.

Where the browser provides text detection natively it is used; otherwise a recognition
engine is downloaded once from our own origin, never a CDN. See
[architecture.md](architecture.md#technology-choices).

## Success criteria

The product succeeds if a regular user feels that reaching for their phone is faster
than typing the code manually, finding a dedicated scanner, emailing themselves, opening
a notes app, or installing anything on the receiving PC.

The best version of this is almost invisible. The user thinks *"I need this text on that
computer"*, scans it, and it appears.
