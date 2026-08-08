/**
 * Minimal DOM helpers.
 *
 * Everything here sets `textContent`, never `innerHTML`. Scan values are
 * attacker-influenced text — a session can be joined by anyone who photographs
 * the pairing QR — so they must never be parsed as markup.
 */

type Child = Node | string | null | false | undefined;

interface Options {
  class?: string;
  text?: string;
  attrs?: Record<string, string>;
  on?: Partial<Record<keyof HTMLElementEventMap, (event: Event) => void>>;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  options: Options = {},
  children: Child[] = [],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (options.class) node.className = options.class;
  if (options.text !== undefined) node.textContent = options.text;

  for (const [name, value] of Object.entries(options.attrs ?? {})) {
    node.setAttribute(name, value);
  }
  for (const [event, handler] of Object.entries(options.on ?? {})) {
    if (handler) node.addEventListener(event, handler as EventListener);
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child);
  }
  return node;
}

export function clear(node: Element): void {
  node.replaceChildren();
}

/** mm:ss, floored at zero. */
export function formatCountdown(msRemaining: number): string {
  const total = Math.max(0, Math.floor(msRemaining / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/**
 * How long ago a scan landed, at one significant unit.
 *
 * Coarse on purpose. This answers "is what I am looking at the code I just
 * scanned, or the one before it?" — a question that never needs a precise
 * answer, and asking for one would mean a faster repaint for no gain.
 */
export function formatAge(msElapsed: number): string {
  const seconds = Math.max(0, Math.floor(msElapsed / 1000));
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.floor(minutes / 60)}h ago`;
}

/**
 * A symbology name for display: `CODE_128` reads as `CODE 128`.
 *
 * Presentation only. The decoder already normalised these to a canonical
 * upper-snake form, and the relay caps the field at 32 characters, but this is
 * still a value that arrived over the wire — it goes to `textContent` like
 * everything else, never into markup.
 */
export function formatSymbology(format: string): string {
  return format.replace(/_/g, " ");
}
