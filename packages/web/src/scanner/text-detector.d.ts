/**
 * Minimal ambient types for the Text Detection API, which is not in lib.dom.
 *
 * The Android side of the Shape Detection API is backed by ML Kit, so where this
 * exists it is both fast and better at printed text than anything we could ship
 * ourselves. Everything else falls back to WASM — see ocr.ts.
 */

interface DetectedText {
  rawValue: string;
  boundingBox: DOMRectReadOnly;
}

declare class TextDetector {
  constructor();
  detect(source: ImageBitmapSource): Promise<DetectedText[]>;
}

interface Window {
  TextDetector?: typeof TextDetector;
}

/**
 * The WASM fallback, typed down to the surface ocr.ts actually uses.
 *
 * The dist path rather than the package root on purpose: `tesseract.js`'s own
 * entry is CommonJS source that pulls in Node-only modules, while this build is
 * a self-contained ESM bundle. Its shipped types describe the whole library,
 * including a Node `Buffer`; declaring the four members we call keeps the
 * dependency surface small and visible, exactly as the BarcodeDetector types
 * above do for the native path.
 */
declare module "tesseract.js/dist/tesseract.esm.min.js" {
  /** Engine lifecycle only: a status name and a 0..1 fraction. Never content. */
  export interface TesseractProgress {
    status: string;
    progress: number;
  }

  /** Pixel corners in the coordinates of the image that was recognised. */
  export interface TesseractBbox {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
  }

  export interface TesseractLine {
    text: string;
    confidence: number;
    bbox: TesseractBbox;
  }

  export interface TesseractParagraph {
    lines: TesseractLine[];
  }

  export interface TesseractBlock {
    paragraphs: TesseractParagraph[];
  }

  export interface TesseractPage {
    text: string;
    blocks: TesseractBlock[] | null;
  }

  export interface TesseractWorker {
    setParameters(params: Record<string, string>): Promise<unknown>;
    recognize(
      image: HTMLCanvasElement,
      options?: Record<string, unknown>,
      output?: { text?: boolean; blocks?: boolean },
    ): Promise<{ data: TesseractPage }>;
    terminate(): Promise<unknown>;
  }

  export interface TesseractWorkerOptions {
    workerPath: string;
    corePath: string;
    langPath: string;
    gzip: boolean;
    workerBlobURL: boolean;
    logger: (message: TesseractProgress) => void;
    errorHandler: (error: unknown) => void;
  }

  const Tesseract: {
    createWorker(
      langs: string,
      oem: number,
      options: Partial<TesseractWorkerOptions>,
    ): Promise<TesseractWorker>;
  };

  export default Tesseract;
}
