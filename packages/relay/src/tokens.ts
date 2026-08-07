import { randomBytes, timingSafeEqual } from "node:crypto";
import { SESSION_ID_BYTES, TOKEN_BYTES } from "@barcode/protocol";

/** Opaque, loggable session handle. 128 bits. Grants nothing on its own. */
export function newSessionId(): string {
  return randomBytes(SESSION_ID_BYTES).toString("base64url");
}

/** A 256-bit secret. Used for receiverToken, pairToken and scannerToken alike. */
export function newToken(): string {
  return randomBytes(TOKEN_BYTES).toString("base64url");
}

/**
 * Constant-time string comparison.
 *
 * Length is compared first and does leak, which is harmless here: every token we
 * issue is the same length, so a length mismatch already means "not one of ours".
 */
export function secretEquals(a: string | null | undefined, b: string | null | undefined): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}
