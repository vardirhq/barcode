/**
 * Minimal ambient types for the Barcode Detection API, which is not in lib.dom.
 * Chrome on Android implements it natively and hardware-accelerated, which is
 * why it is the primary decode path. Everything else falls back to WASM.
 */

interface DetectedBarcode {
  rawValue: string;
  format: string;
  boundingBox: DOMRectReadOnly;
}

interface BarcodeDetectorOptions {
  formats?: string[];
}

declare class BarcodeDetector {
  constructor(options?: BarcodeDetectorOptions);
  static getSupportedFormats(): Promise<string[]>;
  detect(source: ImageBitmapSource): Promise<DetectedBarcode[]>;
}

interface Window {
  BarcodeDetector?: typeof BarcodeDetector;
}
