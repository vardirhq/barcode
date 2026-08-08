import qrcode from "qrcode-generator";

/**
 * Render a pairing URL as an SVG QR.
 *
 * Rendered client-side on purpose: asking a server to draw the QR would mean
 * putting the pairing secret in a request URL, which is exactly what the
 * fragment scheme exists to avoid.
 */
export function renderQr(value: string): SVGSVGElement {
  // Type 0 = auto-size for the data. Error correction M survives the glare and
  // camera angles of a screen photographed across a counter.
  const qr = qrcode(0, "M");
  qr.addData(value);
  qr.make();

  const count = qr.getModuleCount();
  const quiet = 2;
  const size = count + quiet * 2;

  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
  svg.setAttribute("shape-rendering", "crispEdges");
  svg.setAttribute("role", "img");
  // Describes the action, not the encoded URL — a screen reader announcing a
  // pairing secret would be its own kind of leak.
  svg.setAttribute("aria-label", "Pairing code. Scan it with the scanner on your phone.");

  for (let row = 0; row < count; row += 1) {
    for (let col = 0; col < count; col += 1) {
      if (!qr.isDark(row, col)) continue;
      const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      rect.setAttribute("x", String(col + quiet));
      rect.setAttribute("y", String(row + quiet));
      rect.setAttribute("width", "1");
      rect.setAttribute("height", "1");
      svg.appendChild(rect);
    }
  }
  return svg;
}
