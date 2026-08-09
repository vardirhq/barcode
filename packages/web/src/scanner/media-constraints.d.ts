/**
 * Camera controls the platforms implement but lib.dom does not declare.
 *
 * Torch, focus mode and points of interest are all in the MediaStream Image
 * Capture spec and all shipped in Chrome on Android — the primary target — but
 * TypeScript's DOM library only carries the settled core of getUserMedia. These
 * are declaration merges onto the real interfaces rather than casts at each call
 * site, so an unsupported key is a compile error instead of an `any`.
 *
 * Deliberately not named `camera.d.ts`: a declaration file sitting beside a
 * module of the same name is taken as that module's own types, which would
 * quietly replace `camera.ts` and drop every global below.
 */

interface MediaTrackConstraintSet {
  torch?: ConstrainBoolean;
  focusMode?: ConstrainDOMString;
  focusDistance?: ConstrainDouble;
  zoom?: ConstrainDouble;
  /** Normalised 0–1 frame coordinates for tap-to-focus. */
  pointsOfInterest?: { x: number; y: number }[];
}

interface MediaTrackCapabilities {
  torch?: boolean;
  focusMode?: string[];
  focusDistance?: { min: number; max: number; step: number };
  zoom?: { min: number; max: number; step: number };
}

interface MediaTrackSettings {
  torch?: boolean;
  focusMode?: string;
  zoom?: number;
}
