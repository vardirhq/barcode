# Development notes

Read [docs/product-overview.md](docs/product-overview.md) first. The scope discipline is
the point of this product, not a phase of it.

## Non-negotiables

These are decided. Changing one means changing the product, so raise it rather than
quietly working around it.

1. **Never log scan content.** Values, tokens, and full pairing URLs stay out of every
   log, exception message, metric, and crash report. Log `sessionId`, format, and length.
   See [docs/security.md](docs/security.md#logging-rules).
2. **Never persist scan content.** No database, no disk, no cache. Session state lives in
   process memory and dies with the session.
3. **Pairing secrets live in the URL fragment**, never the query string, so they cannot
   reach a server log or a `Referer` header.
4. **Send the raw decode.** No trimming, case changes, or hyphen stripping unless the user
   explicitly enabled a transformation. Silently altering a product key is a data-loss bug.
5. **Success feedback follows the ack.** The phone shows a scan as delivered only after
   `scan_ack`, never on local decode.
6. **One scanner per session.** The `pairToken` is single-use. This is the main mitigation
   against the injection threat, not a nicety.
7. **No third-party scripts on the receiver page.** Anything loaded there can read scanned
   values.
8. **The pairing QR always encodes an `https://` URL**, never a custom scheme, so it works
   with and without the native app installed.

## Working on this

- Shared protocol types live in `packages/protocol` and are the source of truth for the
  relay, the receiver, and the web scanner. Change them there first.
- Structured logging with an explicit field allowlist. Never spread a message object into
  a log call.
- The receiver has roughly five states — see [docs/ui-spec.md](docs/ui-spec.md). Model
  them explicitly rather than deriving UI from a pile of booleans.
- When adding a feature, check it against the out-of-scope list in
  [docs/roadmap.md](docs/roadmap.md#explicitly-out-of-scope) before building it.
