/**
 * Barcode decoding, native-first.
 *
 * `BarcodeDetector` is present and hardware-accelerated in Chrome on Android —
 * the primary target — so it is tried first. Everything else (iOS Safari,
 * Firefox, most desktops) falls back to a WASM build of ZXing, which is slower
 * but works everywhere.
 *
 * The user never picks a format. See docs/product-overview.md#supported-code-formats.
 */

export interface DecodedCode {
  value: string;
  /** Normalised symbology name, e.g. CODE_128. Safe to log; the value is not. */
  format: string;
}

export interface Decoder {
  readonly kind: "native" | "wasm";
  detect(source: HTMLVideoElement): Promise<DecodedCode[]>;
  /** Suggested gap between frames. WASM needs more room than the native path. */
  readonly intervalMs: number;
}

/**
 * The two engines name symbologies differently, and the name is what gets
 * logged and shown. Both are mapped to one canonical set so a CODE_128 scan
 * reads the same whichever decoder produced it.
 */
const CANONICAL: Record<string, string> = {
  // BarcodeDetector
  qr_code: "QR_CODE",
  code_128: "CODE_128",
  code_39: "CODE_39",
  code_93: "CODE_93",
  ean_13: "EAN_13",
  ean_8: "EAN_8",
  upc_a: "UPC_A",
  upc_e: "UPC_E",
  data_matrix: "DATA_MATRIX",
  itf: "ITF",
  codabar: "CODABAR",
  pdf417: "PDF_417",
  aztec: "AZTEC",
  // ZXing
  QRCode: "QR_CODE",
  Code128: "CODE_128",
  Code39: "CODE_39",
  Code93: "CODE_93",
  EAN13: "EAN_13",
  EAN8: "EAN_8",
  UPCA: "UPC_A",
  UPCE: "UPC_E",
  DataMatrix: "DATA_MATRIX",
  ITF: "ITF",
  Codabar: "CODABAR",
  PDF417: "PDF_417",
  Aztec: "AZTEC",
  DataBar: "DATABAR",
  DataBarExp: "DATABAR",
  DataBarLtd: "DATABAR",
};

/** Formats required by docs/product-overview.md, plus anything else cheap to add. */
const NATIVE_FORMATS = [
  "qr_code",
  "code_128",
  "code_39",
  "code_93",
  "ean_13",
  "ean_8",
  "upc_a",
  "upc_e",
  "data_matrix",
  "itf",
  "codabar",
  "pdf417",
  "aztec",
];

const WASM_FORMATS = [
  "QRCode",
  "Code128",
  "Code39",
  "Code93",
  "EAN13",
  "EAN8",
  "UPCA",
  "UPCE",
  "DataMatrix",
  "ITF",
  "Codabar",
  "PDF417",
  "Aztec",
  "DataBar",
] as const;

function normaliseFormat(raw: string): string {
  return CANONICAL[raw] ?? raw.replace(/[\s-]/g, "_").toUpperCase();
}

async function createNativeDecoder(): Promise<Decoder | null> {
  const Ctor = window.BarcodeDetector;
  if (!Ctor) return null;

  let supported: string[];
  try {
    supported = await Ctor.getSupportedFormats();
  } catch {
    return null;
  }

  const formats = NATIVE_FORMATS.filter((f) => supported.includes(f));
  // A detector that only knows one or two symbologies is worse than the WASM
  // path; retail packaging mixes QR and 1D codes freely.
  if (formats.length < 4) return null;

  const detector = new Ctor({ formats });

  return {
    kind: "native",
    intervalMs: 100,
    async detect(source) {
      const found = await detector.detect(source);
      return found.map((code) => ({
        value: code.rawValue,
        format: normaliseFormat(code.format),
      }));
    },
  };
}

async function createWasmDecoder(): Promise<Decoder> {
  // Dynamic import keeps the WASM glue out of the entry bundle on devices that
  // never need it — which is most of the target hardware.
  const [{ prepareZXingModule, readBarcodes }, wasmUrl] = await Promise.all([
    import("zxing-wasm/reader"),
    import("zxing-wasm/reader/zxing_reader.wasm?url").then((m) => m.default),
  ]);

  // The default loader fetches from a CDN, which the relay's CSP blocks and
  // which would leak that this page is in use to a third party. Serve it locally.
  prepareZXingModule({ overrides: { locateFile: () => wasmUrl } });

  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });

  return {
    kind: "wasm",
    intervalMs: 250,
    async detect(source) {
      if (!context) return [];

      // Downscale: ZXing reads a 640px-wide frame about as well as a 1080p one
      // and several times faster.
      const scale = Math.min(1, 640 / (source.videoWidth || 640));
      canvas.width = Math.max(1, Math.round(source.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(source.videoHeight * scale));
      context.drawImage(source, 0, 0, canvas.width, canvas.height);

      const image = context.getImageData(0, 0, canvas.width, canvas.height);
      const results = await readBarcodes(image, {
        tryHarder: true,
        formats: [...WASM_FORMATS],
        maxNumberOfSymbols: 1,
      });

      return results
        .filter((result) => result.isValid && result.text.length > 0)
        .map((result) => ({ value: result.text, format: normaliseFormat(result.format) }));
    },
  };
}

export async function createDecoder(): Promise<Decoder> {
  return (await createNativeDecoder()) ?? (await createWasmDecoder());
}
