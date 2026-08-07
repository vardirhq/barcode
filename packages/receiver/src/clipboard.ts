/**
 * Clipboard writes fail for reasons outside our control — no permission, no
 * document focus, a policy that blocks the API entirely — so every call site has
 * to cope with failure rather than assume success.
 */
export async function copyText(value: string): Promise<boolean> {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // Fall through to the selection-based path below.
    }
  }

  // Legacy fallback for insecure contexts, e.g. a self-hosted relay reached over
  // plain HTTP on a LAN. Deprecated, but it is this or nothing there.
  const staging = document.createElement("textarea");
  staging.value = value;
  staging.setAttribute("readonly", "");
  staging.style.position = "fixed";
  staging.style.opacity = "0";
  document.body.appendChild(staging);
  staging.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  staging.remove();
  return ok;
}
