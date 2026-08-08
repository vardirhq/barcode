/**
 * Broad content recognition, for the phone's display only.
 *
 * The value sent over the wire is always the raw decode. Recognition exists to
 * make the confirmation on screen readable — never to transform what gets sent.
 * Silently altering a product key is the worst bug this product could ship.
 * See docs/product-overview.md#content-handling.
 */

export type ContentKind = "url" | "wifi" | "numeric" | "key" | "text";

export interface Recognised {
  kind: ContentKind;
  /** Short heading shown above the value, e.g. "Website". */
  label: string;
  /** What to show. Never what to send. */
  display: string;
}

export function recognise(value: string): Recognised {
  if (/^https?:\/\/\S+$/i.test(value)) {
    return { kind: "url", label: "Website", display: value };
  }

  if (/^WIFI:/i.test(value)) {
    const ssid = /(?:^|;)S:((?:[^;\\]|\\.)*)/i.exec(value)?.[1];
    return {
      kind: "wifi",
      label: "Wi-Fi network",
      // Show the network name; the password stays off screen even though the
      // full payload is what gets sent.
      display: ssid ? ssid.replace(/\\(.)/g, "$1") : "Wi-Fi credentials",
    };
  }

  if (/^\d{6,}$/.test(value)) {
    return { kind: "numeric", label: "Barcode", display: value };
  }

  if (/^[A-Z0-9]{4,}(?:[-\s][A-Z0-9]{4,}){1,}$/i.test(value)) {
    return { kind: "key", label: "Key", display: value };
  }

  return { kind: "text", label: "Text", display: value };
}
