/**
 * Printed-text capture, native-first.
 *
 * Some of what a technician has to enter is not encoded at all: a serial number
 * printed on a chassis label, a Wi-Fi password on the back of a router, a
 * product key on a card with no barcode beside it. Reading those off the camera
 * is the same job the rest of the app does, with one difference that governs
 * every decision here: **a decode is exact and a transcription is a guess.**
 *
 * So this module never decides anything. It returns ranked candidates, the UI
 * shows them, and a human picks one. What is shown is byte-for-byte what gets
 * sent.
 *
 * ## Why it reads the same band several times
 *
 * A single read of a product key is not reliable enough to be worth shipping.
 * Measured against rendered labels under camera-like conditions — soft focus,
 * glare, a couple of degrees of tilt, sensor noise — one read of the full frame
 * recovered the exact string about a third of the time.
 *
 * Two things fix most of that, and neither is a better engine:
 *
 * 1. **Read a band, not the frame.** The user aims at one line. Cropping to it
 *    and scaling it up turns a 40-pixel-tall glyph into a 120-pixel one, which
 *    is the difference between a guess and a reading.
 * 2. **Read it at several scales and compare.** Rescaling perturbs the engine
 *    enough that its mistakes stop lining up, so a character three scales agree
 *    on is almost certainly right. Re-reading consecutive *camera frames* does
 *    not work — a steady phone on a static label gives near-identical frames and
 *    the engine repeats its errors exactly. The variation has to be introduced
 *    deliberately.
 *
 * Ranking then treats reads that differ only in whitespace as agreeing, because
 * the single most common failure was a space appearing beside a hyphen with
 * every character correct. That is a ranking rule, not a rewrite: both forms
 * stay in the list and the user picks the one they can see is right.
 */

/**
 * Target heights, in pixels, to scale a line crop to before each read.
 *
 * Three reads of one captured line. The spread is what decorrelates the engine's
 * mistakes. Measured: one scale recovered 33% of strings as the top candidate,
 * three recovered 39%, and a fourth bought nothing while costing 40% more time.
 */
const SCALES = [240, 340, 460];

/** Never enlarge past this. Beyond it the interpolation invents detail. */
const MAX_UPSCALE = 6;

/** Enough choices to cover a mis-aimed band, few enough to stay a glance. */
const MAX_CANDIDATES = 6;

/** A line the engine read. `value` is exactly what would be sent. */
export interface TextCandidate {
  value: string;
  /** How many of the reads produced this exact string. */
  matched: number;
  /** How many reads there were. `matched === of` is unanimous. */
  of: number;
}

/**
 * A line found in the frame, with where it sits.
 *
 * The box is in fractions of the frame so the UI can draw it over the frozen
 * picture at any display size, and so the crop for a closer read is taken from
 * the same rectangle the user tapped.
 */
export interface TextRegion {
  /** The rough first-pass reading. Enough to recognise the line, not to send. */
  preview: string;
  box: { x: number; y: number; w: number; h: number };
}

export interface TextReader {
  readonly kind: "native" | "wasm";
  /** First pass: every line in the frame and where it is. */
  findText(frame: HTMLCanvasElement): Promise<TextRegion[]>;
  /** Second pass: read one line closely, best candidate first. */
  readRegion(frame: HTMLCanvasElement, box: TextRegion["box"]): Promise<TextCandidate[]>;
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
 * PSM 6, "a single uniform block of text", for finding lines in a frame.
 *
 * Not the single-line mode. Told an image is one line when it is five, Tesseract
 * does not return a poor answer — it returns *nothing*, which is what "No text
 * found" on a photographed receipt turned out to be. Measured on a frame with
 * three lines: single-line mode returned empty, block mode returned all three
 * cleanly, and on a genuine single line the two are identical.
 */
const PSM_BLOCK = "6";

/**
 * PSM 7, "a single text line", for the second pass.
 *
 * Here the claim is true: the crop is one line the user pointed at, so layout
 * analysis has nothing to do but go wrong. Raw-line mode (13) was measured too
 * and failed completely.
 */
const PSM_SINGLE_LINE = "7";

/** Grown around a tapped line before re-reading, as a fraction of its height. */
const CROP_PADDING = 0.3;

/** A line the engine found, in the pixel coordinates of the image it read. */
interface EngineLine {
  text: string;
  box: { x: number; y: number; w: number; h: number };
}

/**
 * One engine pass over one image. The multi-scale work and the two-pass flow sit
 * above this, so both engines get them.
 */
interface TextEngine {
  readonly kind: "native" | "wasm";
  /** Lines with their positions. `single` promises the image holds one line. */
  read(image: HTMLCanvasElement, single: boolean): Promise<EngineLine[]>;
  destroy(): void;
}

function toLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** Crop a region and scale it to `targetHeight`, preserving its shape. */
function cropScaled(
  frame: HTMLCanvasElement,
  box: { x: number; y: number; w: number; h: number },
  targetHeight: number,
): HTMLCanvasElement {
  const pad = box.h * frame.height * CROP_PADDING;
  const sx = Math.max(0, box.x * frame.width - pad);
  const sy = Math.max(0, box.y * frame.height - pad);
  const sw = Math.min(frame.width - sx, box.w * frame.width + pad * 2);
  const sh = Math.min(frame.height - sy, box.h * frame.height + pad * 2);

  const factor = Math.min(MAX_UPSCALE, Math.max(1, targetHeight / sh));
  const out = document.createElement("canvas");
  out.width = Math.max(1, Math.round(sw * factor));
  out.height = Math.max(1, Math.round(sh * factor));

  const ctx = out.getContext("2d");
  if (ctx) {
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    // White behind the crop: padding that runs past the frame edge should read
    // as paper, not as a black bar the engine treats as an ink blot.
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.drawImage(frame, sx, sy, sw, sh, 0, 0, out.width, out.height);
  }
  return out;
}

const compact = (value: string): string => value.replace(/\s+/g, "");

/**
 * Rank the reads of one band by how many of them agree.
 *
 * Reads differing only in whitespace count towards the whitespace-free form, so
 * the common `ABCDE -FGHIJ` / `ABCDE-FGHIJ` split resolves instead of splitting
 * the vote. The whitespace-free form is only *added* to the list — never
 * substituted for what was read — so a value that genuinely contains a space,
 * like `S/N 4820193X`, still wins on its own count.
 */
function rank(reads: string[]): TextCandidate[] {
  const usable = reads.filter((read) => read.length > 0);
  if (usable.length === 0) return [];

  const exact = new Map<string, number>();
  const bare = new Map<string, number>();
  for (const read of usable) {
    exact.set(read, (exact.get(read) ?? 0) + 1);
    const key = compact(read);
    bare.set(key, (bare.get(key) ?? 0) + 1);
  }

  const candidates: TextCandidate[] = [];
  for (const [value, matched] of exact) {
    candidates.push({ value, matched, of: usable.length });
  }
  for (const [value, matched] of bare) {
    if (exact.has(value)) continue;
    // Only worth offering when collapsing the whitespace actually unified reads
    // that were otherwise split.
    const bestExact = Math.max(
      0,
      ...[...exact].filter(([read]) => compact(read) === value).map(([, count]) => count),
    );
    if (matched > bestExact) candidates.push({ value, matched, of: usable.length });
  }

  candidates.sort((a, b) => b.matched - a.matched || b.value.length - a.value.length);
  return candidates.slice(0, MAX_CANDIDATES);
}

async function createNativeEngine(): Promise<TextEngine | null> {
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
    async read(image) {
      const blocks = await detector.detect(image);
      return blocks
        .map((block) => ({
          text: toLines(block.rawValue).join(" "),
          box: {
            x: block.boundingBox.x,
            y: block.boundingBox.y,
            w: block.boundingBox.width,
            h: block.boundingBox.height,
          },
        }))
        .filter((line) => line.text.length > 0);
    },
    destroy() {},
  };
}

async function createWasmEngine(onProgress?: OcrProgress): Promise<TextEngine> {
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

  let mode = "";
  const setMode = async (next: string): Promise<void> => {
    if (mode === next) return;
    mode = next;
    await worker.setParameters({ tessedit_pageseg_mode: next });
  };

  return {
    kind: "wasm",
    async read(image, single) {
      await setMode(single ? PSM_SINGLE_LINE : PSM_BLOCK);
      const { data } = await worker.recognize(image, {}, { text: true, blocks: true });

      const lines = (data.blocks ?? [])
        .flatMap((block) => block.paragraphs ?? [])
        .flatMap((paragraph) => paragraph.lines ?? []);

      if (lines.length > 0) {
        return lines
          .map((line) => ({
            text: line.text.trim(),
            box: {
              x: line.bbox.x0,
              y: line.bbox.y0,
              w: line.bbox.x1 - line.bbox.x0,
              h: line.bbox.y1 - line.bbox.y0,
            },
          }))
          .filter((line) => line.text.length > 0);
      }

      // `blocks` is the structured output. If a build ever stops returning it,
      // the flat text is still usable — just without anywhere to draw it.
      return toLines(data.text ?? "").map((text) => ({
        text,
        box: { x: 0, y: 0, w: image.width, h: image.height },
      }));
    },
    destroy() {
      void worker.terminate();
    },
  };
}

export async function createTextReader(onProgress?: OcrProgress): Promise<TextReader> {
  const engine = (await createNativeEngine()) ?? (await createWasmEngine(onProgress));

  return {
    kind: engine.kind,

    async findText(frame) {
      const lines = await engine.read(frame, false);
      return lines.map((line) => ({
        preview: line.text,
        box: {
          x: line.box.x / frame.width,
          y: line.box.y / frame.height,
          w: line.box.w / frame.width,
          h: line.box.h / frame.height,
        },
      }));
    },

    async readRegion(frame, box) {
      const reads: string[] = [];
      for (const target of SCALES) {
        const lines = await engine.read(cropScaled(frame, box, target), true);
        // The crop is one line the user pointed at. If the engine splits it
        // anyway, the longest piece is the one they meant.
        const longest = lines.map((line) => line.text).sort((a, b) => b.length - a.length)[0];
        reads.push(longest ?? "");
      }
      return rank(reads);
    },

    destroy() {
      engine.destroy();
    },
  };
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
