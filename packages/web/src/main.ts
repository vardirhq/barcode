/**
 * Single entry point for both devices.
 *
 * This file only wires the browser to `roleForUrl`, which holds the decision and
 * the reasoning behind it — see `@barcode/protocol`'s pairing module. Nothing
 * here sniffs a user agent.
 */
import { roleForUrl, type Role } from "@barcode/protocol";

/**
 * Deliberately sessionStorage: the role should die with the tab, exactly like the
 * receiver's credential does.
 */
const ROLE_KEY = "barcode.role";

/**
 * Storage access throws rather than returning null in some privacy modes, and a
 * missing latch only costs a reload landing on the receiver — never fatal.
 */
function readLatchedRole(): string | null {
  try {
    return sessionStorage.getItem(ROLE_KEY);
  } catch {
    return null;
  }
}

function latchRole(role: Role): void {
  try {
    sessionStorage.setItem(ROLE_KEY, role);
  } catch {
    /* see readLatchedRole */
  }
}

const role = roleForUrl(location, readLatchedRole());
latchRole(role);

// Dynamic imports, so the receiver never downloads the scanner bundle or the WASM
// decoder. Keeping the receiver's cold load small is a stated design goal — it is
// opened on an unfamiliar PC, often on poor connectivity.
if (role === "scanner") {
  const { init } = await import("./scanner/main.js");
  init();
} else {
  const { init } = await import("./receiver/main.js");
  init();
}
