/**
 * Getting the technician's attention when a scan lands in a backgrounded tab.
 *
 * This is the most important interaction detail in the product. When a scan
 * arrives the technician is looking at the activation form, not at us, and the
 * Clipboard API refuses to write while the document is unfocused — so
 * "scan and it's on your clipboard" cannot be delivered directly.
 *
 * What we do instead: signal out-of-band (title, favicon, optional
 * notification), and attempt the clipboard write the instant focus comes back.
 * See docs/ui-spec.md#the-focus-problem.
 */

const BASE_TITLE = "Scanner";

/**
 * Two states, distinguished by shape as well as colour: idle is a flat bar, a
 * waiting scan is a barcode. At 16px in a crowded tab strip the silhouette is
 * what the technician actually catches out of the corner of an eye.
 *
 * Palette matches src/theme.css.
 */
const favicon = (bars: string): string =>
  "data:image/svg+xml," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">` +
      `<rect width="16" height="16" rx="3" fill="#100e0c"/>${bars}</svg>`,
  );

const FAVICON_IDLE = favicon(`<rect x="3" y="7" width="10" height="2" rx="1" fill="#4a4038"/>`);

const FAVICON_ACTIVE = favicon(
  [
    `<rect x="3" y="3" width="1.5" height="10" fill="#8b6bff"/>`,
    `<rect x="5.5" y="3" width="1" height="10" fill="#8b6bff"/>`,
    `<rect x="7.5" y="3" width="2" height="10" fill="#8b6bff"/>`,
    `<rect x="10.5" y="3" width="1" height="10" fill="#8b6bff"/>`,
    `<rect x="12.5" y="3" width="1.5" height="10" fill="#8b6bff"/>`,
  ].join(""),
);

function faviconLink(): HTMLLinkElement {
  let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) {
    link = document.createElement("link");
    link.rel = "icon";
    document.head.appendChild(link);
  }
  return link;
}

export function isForeground(): boolean {
  return !document.hidden && document.hasFocus();
}

/** Flag a scan that arrived while the user was elsewhere. */
export function signalArrival(preview: string): void {
  const short = preview.length > 24 ? `${preview.slice(0, 24)}…` : preview;
  document.title = `● ${short} — ${BASE_TITLE}`;
  faviconLink().href = FAVICON_ACTIVE;
}

export function clearSignal(): void {
  document.title = BASE_TITLE;
  faviconLink().href = FAVICON_IDLE;
}

/**
 * Fires when the tab becomes both visible and focused. Both events matter:
 * `visibilitychange` misses an alt-tab between two visible windows, and `focus`
 * misses a tab switch within the same window.
 */
export function onForeground(callback: () => void): void {
  const handler = (): void => {
    if (isForeground()) callback();
  };
  document.addEventListener("visibilitychange", handler);
  window.addEventListener("focus", handler);
}

/**
 * Best-effort desktop notification. Permission is requested only after the user
 * has clicked something, never on load, and the product works identically
 * without it.
 */
export function notifyScan(): void {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  try {
    // Body deliberately omits the value: a notification banner is visible to
    // anyone near the screen, including the customer.
    new Notification("Scan received", { body: "Open the tab to copy it.", silent: true });
  } catch {
    // Notification constructors throw on some platforms. Nothing depends on this.
  }
}

export function requestNotificationPermission(): void {
  if (!("Notification" in window) || Notification.permission !== "default") return;
  void Notification.requestPermission();
}
