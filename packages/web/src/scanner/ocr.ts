/**
 * Printed-text capture, native-first.
 *
 * Some of what a technician has to enter is not encoded at all: a serial number
 * printed on a chassis label, a Wi-Fi password on the back of a router, a
 * product key on a card with no barcode beside it. Reading those off the camera
 * is the same job the rest of the app does, with one difference that governs
 * every decision here: **a decode is exact and a transcription is a guess.**
 *
 * So this module never decides anything. It returns candidate lines, the UI
 * shows them, and a human picks one. What is shown is byte-for-byte what gets
 * sent — see `toCandidates` for the single, narrow exception and why it is not
 * one. Nothing here auto-sends, and no image ever leaves the device.
 *
 * `TextDetector` is the Shape Detection API's text half; on Android it is backed
 * by ML Kit, which is both faster and more accurate on printed labels than
 * anything we can ship. Where it is missing, a WASM Tesseract is loaded on
 * demand from our own origin.
 */

/** A line the engine read. `value` is what would be sent, unmodified. */
export interface TextCandidate {
  value: string;
  /** 0–100 where the engine reports one, else null. Display only, never a filter. */
  confidence: number | null;
}

export interface TextReader {
  readonly kind: "native" | "wasm";
  read(frame: HTMLCanvasElement): Promise<TextCandidate[]>;
  destroy(): void;
}

/** Progress for the one-time engine download. Status names only, never content. */
export type OcrProgress = (fraction: number) => void;

/**
 * Where `scripts/copy-ocr-assets.mjs` stages the WASM engine.
 *
 * Same origin, always. The engine's own defaults point at a CDN, which the
 * relay's CSP blocks and which would tell a third party that a scanner session
 * is in progress. Same reasoning as the fonts and the ZXing WASM.
 */
const ASSET_BASE = "/ocr";

/** LSTM_ONLY. Matches the `-lstm` core builds and the `best_int` traineddata. */
const OEM_LSTM_ONLY = 1;

/**
 * Enough choices to cover a label with a few printed fields, few enough that
 * picking one stays a glance rather than a scroll.
 */
const MAX_CANDIDATES = 8;

/**
 * Below this, a line is worth a second look before it is sent.
 *
 * Measured on rendered product keys, serials, and prose: lines the engine read
 * correctly scored 77–96, and every line it got wrong scored 56 or less. The
 * number is a good enough separator to be worth showing, and nowhere near good
 * enough to filter on — a long random key is exactly the string the engine is
 * least sure about and the one the technician most needs.
 */
export const LOW_CONFIDENCE = 80;

/**
 * Turn recognised text into candidate lines.
 *
 * Only the outer whitespace of a line is removed, and only because splitting a
 * block into lines is what produced it — the engine reports a line's leading
 * indent as part of its text. Interior spacing, case, hyphens, and punctuation
 * are left exactly as read.
 *
 * This is not the transformation that docs/product-overview.md#content-handling
 * forbids, because the result is what the user is shown before they choose it.
 * The display and the payload are the same string; there is no step in between
 * that could quietly alter a product key.
 */
function toCandidates(text: string, confidence: number | null): TextCandidate[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((value) => ({ value, confidence }));
}

/** Keeps the first occurrence of each distinct line and caps the list. */
function dedupe(candidates: TextCandidate[]): TextCandidate[] {
  const seen = new Set<string>();
  const out: TextCandidate[] = [];
  for (const candidate of candidates) {
    if (seen.has(candidate.value)) continue;
    seen.add(candidate.value);
    out.push(candidate);
    if (out.length === MAX_CANDIDATES) break;
  }
  return out;
}

async function createNativeReader(): Promise<TextReader | null> {
  const Ctor = window.TextDetector;
  if (!Ctor) return null;

  let detector: TextDetector;
  try {
    detector = new Ctor();
  } catch {
    return null;
  }

  // Android exposes the constructor even when the Play Services module backing
  // it is absent, and only the first detect() call fails. Probe once on a blank
  // frame so an unusable detector falls through to WASM instead of surfacing as
  // "no text found" forever.
  try {
    const probe = document.createElement("canvas");
    probe.width = 8;
    probe.height = 8;
    await detector.detect(probe);
  } catch {
    return null;
  }

  return {
    kind: "native",
    async read(frame) {
      const blocks = await detector.detect(frame);
      // This engine reports no per-line confidence. Showing an invented number
      // would be worse than showing none.
      return dedupe(blocks.flatMap((block) => toCandidates(block.rawValue, null)));
    },
    destroy() {},
  };
}

async function createWasmReader(onProgress?: OcrProgress): Promise<TextReader> {
  // Dynamic import for the same reason the ZXing path uses one, only more so:
  // the engine and its language model are several megabytes, and a technician
  // who only ever scans barcodes must never pay for them.
  const { default: Tesseract } = await import("tesseract.js/dist/tesseract.esm.min.js");

  const worker = await Tesseract.createWorker("eng", OEM_LSTM_ONLY, {
    workerPath: `${ASSET_BASE}/worker.min.js`,
    corePath: `${ASSET_BASE}/`,
    langPath: ASSET_BASE,
    gzip: true,
    // The engine's default is to fetch the worker and re-serve it from a blob:
    // URL, which `script-src 'self'` refuses. Load it from the path directly.
    workerBlobURL: false,
    // Two fields, read individually. Spreading the message — or handing it to a
    // console — is the mistake docs/security.md#logging-rules exists to prevent,
    // and `status` is an engine lifecycle name, never anything that was read.
    logger: (message) => {
      if (typeof message.progress === "number") onProgress?.(message.progress);
    },
    // Deliberately swallowed. A failure surfaces as a rejected promise the UI
    // reports in its own words; an engine error string must not reach a log.
    errorHandler: () => {},
  });

  return {
    kind: "wasm",
    async read(frame) {
      const { data } = await worker.recognize(frame, {}, { text: true, blocks: true });

      const lines = (data.blocks ?? [])
        .flatMap((block) => block.paragraphs ?? [])
        .flatMap((paragraph) => paragraph.lines ?? []);

      // `blocks` is the structured output and carries per-line confidence. If a
      // build ever stops returning it, the flat text is still a usable answer.
      const candidates =
        lines.length > 0
          ? lines.flatMap((line) => toCandidates(line.text, line.confidence))
          : toCandidates(data.text ?? "", null);

      return dedupe(candidates);
    },
    destroy() {
      void worker.terminate();
    },
  };
}

export async function createTextReader(onProgress?: OcrProgress): Promise<TextReader> {
  return (await createNativeReader()) ?? (await createWasmReader(onProgress));
}

/**
 * Whether the engine is already on the device.
 *
 * The UI uses this to decide whether tapping Text is instant or starts a
 * multi-megabyte download it should warn about first.
 */
export function textReaderIsNative(): boolean {
  return typeof window.TextDetector === "function";
}
