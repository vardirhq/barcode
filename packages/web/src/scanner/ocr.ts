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
 * The strip of the frame text capture reads, as fractions of frame width and
 * height. Full width, because a product key is wide and the whole point is that
 * everything outside the strip is ignored.
 *
 * The height is a compromise between two failure modes. Reading assumes a single
 * line — see `PSM_SINGLE_LINE` — so a band loose enough to admit the line below
 * turns a readable key into two overlapping ones; but a band tight enough to
 * guarantee that clips the tops of glyphs whenever the user's aim is a little
 * off, which is worse. At a 1080p frame this is ~150px: one line of print
 * filling the band's width, with room to be imperfectly centred.
 *
 * The UI draws exactly this rectangle — not a looser one that would quietly read
 * more than the brackets promise. If the two ever disagree, the phone is lying
 * about what it read, and a clipped line is something the user can see and
 * correct.
 */
export const CAPTURE_BAND = { x: 0.04, y: 0.43, w: 0.92, h: 0.14 };

/**
 * Target heights, in pixels, to scale the band to before each read.
 *
 * Three reads of one captured frame. The spread is what decorrelates the
 * engine's mistakes. Measured: one scale recovered 36% of strings as the top
 * candidate, three recovered 42%, and a fourth scale bought nothing while
 * costing 40% more time.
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

export interface TextReader {
  readonly kind: "native" | "wasm";
  /** Read a band cropped from a camera frame, best candidate first. */
  read(band: HTMLCanvasElement): Promise<TextCandidate[]>;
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
 * PSM 7, "treat the image as a single text line".
 *
 * The band is one line tall by construction, so layout analysis has nothing to
 * do but go wrong. Measured against the alternatives on the same frames: the
 * default auto mode was worse, and raw-line mode (13) failed completely.
 */
const PSM_SINGLE_LINE = "7";

/**
 * One engine read of one image. The multi-scale work sits above this so both
 * engines get it.
 */
interface TextEngine {
  readonly kind: "native" | "wasm";
  /** Non-empty trimmed lines, in reading order. */
  read(image: HTMLCanvasElement): Promise<string[]>;
  destroy(): void;
}

function toLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** Scale a band up to `targetHeight`, preserving its shape. */
function scaled(band: HTMLCanvasElement, targetHeight: number): HTMLCanvasElement {
  const factor = Math.min(MAX_UPSCALE, Math.max(1, targetHeight / band.height));
  if (factor <= 1.01) return band;

  const out = document.createElement("canvas");
  out.width = Math.round(band.width * factor);
  out.height = Math.round(band.height * factor);
  const ctx = out.getContext("2d");
  if (ctx) {
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(band, 0, 0, out.width, out.height);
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
      return blocks.flatMap((block) => toLines(block.rawValue));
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

  await worker.setParameters({ tessedit_pageseg_mode: PSM_SINGLE_LINE });

  return {
    kind: "wasm",
    async read(image) {
      const { data } = await worker.recognize(image, {}, { text: true, blocks: true });

      const lines = (data.blocks ?? [])
        .flatMap((block) => block.paragraphs ?? [])
        .flatMap((paragraph) => paragraph.lines ?? []);

      // `blocks` is the structured output. If a build ever stops returning it,
      // the flat text is still a usable answer.
      return lines.length > 0
        ? lines.flatMap((line) => toLines(line.text))
        : toLines(data.text ?? "");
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

    async read(band) {
      const reads: string[] = [];
      for (const target of SCALES) {
        const lines = await engine.read(scaled(band, target));
        // The band holds one line. When the engine splits it anyway, the longest
        // piece is the one the user was aiming at.
        const longest = lines.sort((a, b) => b.length - a.length)[0];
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
