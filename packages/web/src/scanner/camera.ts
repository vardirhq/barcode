/**
 * Camera control: resolution, focus, torch.
 *
 * Barcode decoding is forgiving — ZXing reads a soft 640px frame — so the first
 * version of this asked for 720p, took whatever focus the device happened to be
 * in, and that was enough. Reading printed text is not forgiving. A product key
 * that is slightly out of focus is not "harder to read", it is a different
 * string, and no amount of processing downstream recovers it.
 *
 * So this module exists to get the sharpest frame the device can give:
 *
 *   - **Continuous autofocus, asked for explicitly.** Some Android devices leave
 *     the lens wherever the last app parked it, which for a label held 15 cm away
 *     is a permanently soft picture with no indication anything is wrong.
 *   - **Tap to focus.** Continuous AF hunts on a flat label with little contrast.
 *     Naming the point ends the hunt.
 *   - **More pixels when they matter.** The preview opens at 1080p and text
 *     capture pushes it as high as the device offers, because the band it reads
 *     is a sixth of the frame height and every pixel in it is a pixel of glyph.
 *
 * Every control here degrades to a no-op rather than an error: unsupported
 * constraints are ignored by the platform, and a device that offers none of them
 * still scans.
 */

/** Opening resolution. High enough for text, cheap enough to start quickly. */
const PREVIEW_WIDTH = 1920;
const PREVIEW_HEIGHT = 1080;

/**
 * Ceiling for the text-capture bump. Past this the gain is buried under sensor
 * noise and the preview starts dropping frames on mid-range hardware.
 */
const MAX_CAPTURE_WIDTH = 2560;

export interface Camera {
  readonly stream: MediaStream;
  readonly canTorch: boolean;
  readonly canFocus: boolean;
  setTorch(on: boolean): Promise<boolean>;
  /** Focus on a point in normalised 0–1 frame coordinates. */
  focusAt(x: number, y: number): Promise<boolean>;
  /** Hand focus back to the lens after a tap has pinned it. */
  focusContinuously(): Promise<void>;
  /** Raise the stream to the sharpest mode the device offers, once. */
  raiseResolution(): Promise<void>;
  stop(): void;
}

/**
 * Advanced constraints are advisory: the platform drops any it cannot satisfy
 * instead of failing. Some engines still throw on an unknown key, and a failed
 * focus request must never take the camera down with it.
 */
async function tryConstraints(
  track: MediaStreamTrack,
  set: MediaTrackConstraintSet,
): Promise<boolean> {
  try {
    await track.applyConstraints({ advanced: [set] });
    return true;
  } catch {
    return false;
  }
}

export async function openCamera(): Promise<Camera> {
  const stream = await navigator.mediaDevices.getUserMedia({
    video: {
      facingMode: { ideal: "environment" },
      width: { ideal: PREVIEW_WIDTH },
      height: { ideal: PREVIEW_HEIGHT },
      // Asked for here as well as below: some devices honour it only at open
      // time, others only through applyConstraints, and it costs nothing to do
      // both.
      advanced: [{ focusMode: "continuous" }],
    },
    audio: false,
  });

  const track = stream.getVideoTracks()[0];
  if (!track) throw new Error("no video track");

  const capabilities: MediaTrackCapabilities =
    typeof track.getCapabilities === "function" ? track.getCapabilities() : {};

  const focusModes = capabilities.focusMode ?? [];
  const canFocus = focusModes.length > 0;
  if (focusModes.includes("continuous")) {
    await tryConstraints(track, { focusMode: "continuous" });
  }

  let raised = false;

  return {
    stream,
    canTorch: capabilities.torch === true,
    canFocus,

    async setTorch(on) {
      return tryConstraints(track, { torch: on });
    },

    async focusAt(x, y) {
      // single-shot pins the lens where the user pointed. Continuous would go
      // straight back to hunting, which is the behaviour they are escaping.
      const mode = focusModes.includes("single-shot")
        ? "single-shot"
        : focusModes.includes("manual")
          ? "manual"
          : "continuous";
      return tryConstraints(track, {
        focusMode: mode,
        pointsOfInterest: [{ x, y }],
      });
    },

    async focusContinuously() {
      if (focusModes.includes("continuous")) {
        await tryConstraints(track, { focusMode: "continuous" });
      }
    },

    async raiseResolution() {
      if (raised) return;
      raised = true;

      const maxWidth = capabilities.width?.max;
      const maxHeight = capabilities.height?.max;
      if (!maxWidth || maxWidth <= PREVIEW_WIDTH) return;

      const width = Math.min(maxWidth, MAX_CAPTURE_WIDTH);
      // Keep the frame's shape: the capture band is expressed as a fraction of
      // the frame, so a stream that changed aspect ratio underneath it would
      // quietly move the region being read.
      const height = Math.round(width * (PREVIEW_HEIGHT / PREVIEW_WIDTH));

      try {
        await track.applyConstraints({
          width: { ideal: width },
          height: { ideal: Math.min(height, maxHeight ?? height) },
        });
      } catch {
        // Whatever the stream is already delivering remains usable.
      }
    },

    stop() {
      for (const t of stream.getTracks()) t.stop();
    },
  };
}
