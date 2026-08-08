/**
 * Pairing URL construction and parsing.
 *
 * The credentials live in the URL *fragment*, which browsers never transmit to a
 * server. The secret therefore cannot appear in access logs, Referer headers, or
 * proxy logs — not even on the request that opens the scanner page. Do not move
 * these into the query string. See docs/protocol.md#the-pairing-url.
 */

import type { Role } from "./messages.js";

export const SCANNER_PATH = "/p";

export interface PairingParams {
  sessionId: string;
  pairToken: string;
}

export function buildPairUrl(origin: string, params: PairingParams): string {
  const fragment = new URLSearchParams({ s: params.sessionId, t: params.pairToken });
  return `${origin.replace(/\/+$/, "")}${SCANNER_PATH}#${fragment.toString()}`;
}

/** Parse a `#s=…&t=…` fragment. Returns null for anything unrecognised. */
export function parsePairFragment(fragment: string): PairingParams | null {
  const raw = fragment.startsWith("#") ? fragment.slice(1) : fragment;
  if (raw.length === 0) return null;

  const params = new URLSearchParams(raw);
  const sessionId = params.get("s");
  const pairToken = params.get("t");
  if (!sessionId || !pairToken) return null;

  return { sessionId, pairToken };
}

/** The parts of `location` that decide a role. Keeps this testable without a DOM. */
export interface RoleUrl {
  hash: string;
  pathname: string;
}

/**
 * Decide which half of the product a page should become.
 *
 * Both devices open the same URL, and the role comes from the *pairing
 * fragment* — never from sniffing the user agent. "Is this a phone" is the wrong
 * question; "is this device joining a session or starting one" is the right one,
 * and the fragment answers it exactly. That also gets the awkward cases right: an
 * Android tablet used as the receiver, a laptop with a webcam used as the
 * scanner, a phone forced into desktop mode.
 *
 * `latchedRole` is the caller's stored decision from earlier in the same tab. It
 * matters because the scanner strips the secret out of the address bar as soon as
 * it reads it, so by the next reload the fragment is gone — without the latch the
 * phone would silently come back as a receiver.
 *
 * See docs/architecture.md#single-entry-point.
 */
export function roleForUrl(url: RoleUrl, latchedRole: string | null = null): Role {
  // A pairing link is unambiguous and outranks everything else.
  if (parsePairFragment(url.hash)) return "scanner";

  // A latched role survives the fragment scrub and any later reload.
  if (latchedRole === "scanner") return "scanner";

  // The QR path still signals intent on its own, so a bare `/p/` lands on the
  // scanner's "need a pairing link" state rather than a useless receiver.
  if (url.pathname === SCANNER_PATH || url.pathname.startsWith(`${SCANNER_PATH}/`)) {
    return "scanner";
  }

  return "receiver";
}
