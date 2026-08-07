/**
 * Pairing URL construction and parsing.
 *
 * The credentials live in the URL *fragment*, which browsers never transmit to a
 * server. The secret therefore cannot appear in access logs, Referer headers, or
 * proxy logs — not even on the request that opens the scanner page. Do not move
 * these into the query string. See docs/protocol.md#the-pairing-url.
 */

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
