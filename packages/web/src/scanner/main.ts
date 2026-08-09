import {
  OCR_FORMAT,
  parsePairFragment,
  RelayClient,
  type ConnectionStatus,
  type ServerMessage,
} from "@barcode/protocol";
import { openCamera, type Camera } from "./camera.js";
import { recognise } from "./content.js";
import { createDecoder, type Decoder } from "./decoder.js";
import {
  CAPTURE_BAND,
  createTextReader,
  textReaderIsNative,
  type TextCandidate,
  type TextReader,
} from "./ocr.js";
import { el } from "../dom.js";
import "./style.css";

/** Ignore a repeat of the same value for this long after sending it. */
const DUPLICATE_WINDOW_MS = 1500;
/** …or until the code leaves the frame, whichever comes first. */
const FRAMES_CLEAR_TO_RESET = 2;
/** No ack within this window and the scan is reported as failed, never as sent. */
const ACK_TIMEOUT_MS = 8000;
const CONFIRM_PREF_KEY = "barcode.confirmBeforeSending";

type Phase = "need_link" | "starting" | "scanning" | "ended" | "error";
type SendState = "sending" | "sent" | "failed" | "awaiting_confirm";

/**
 * What the camera is being pointed at. Codes is the product; text capture is the
 * fallback for the label that has no barcode on it. See docs/ui-spec.md#capture-modes.
 */
type Mode = "code" | "text";

interface Pending {
  value: string;
  format: string;
  state: SendState;
  timer: number | null;
}

const root = document.querySelector<HTMLElement>("#app");
if (!root) throw new Error("missing #app");

let phase: Phase = "starting";
let message = "";
let connection: ConnectionStatus = "connecting";
let client: RelayClient | null = null;
let decoder: Decoder | null = null;
let camera: Camera | null = null;
let video: HTMLVideoElement | null = null;
let scanTimer: number | null = null;
/** Bumped whenever the decode loop stops, so an in-flight frame cannot outlive it. */
let scanGeneration = 0;

let pending: Pending | null = null;
let lastSentValue: string | null = null;
let lastSentAt = 0;
let emptyFrames = 0;
let torchOn = false;

/* --- text capture --- */

let mode: Mode = "code";
let reader: TextReader | null = null;
let readerLoading = false;
/** 0–1 for the one-time engine download. Null once there is nothing to report. */
let readerProgress: number | null = null;
let readerFailed = false;
/** Null until a frame has been captured; empty means the engine found nothing. */
let candidates: TextCandidate[] | null = null;
let reading = false;
/**
 * Scans this session has confirmed delivered. Counts acks, not decodes, for the
 * same reason the success flash does — a number that includes scans the computer
 * never received would be the same lie in a quieter voice.
 *
 * A plain counter in memory. Nothing about it is persisted; it dies with the page.
 */
let deliveredCount = 0;

const confirmBeforeSending = (): boolean =>
  localStorage.getItem(CONFIRM_PREF_KEY) === "true";

/* ------------------------------------------------------------------ */
/* Bootstrap                                                           */
/* ------------------------------------------------------------------ */

function wsUrlFromLocation(): string {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${location.host}/ws`;
}

async function start(): Promise<void> {
  const params = parsePairFragment(location.hash);
  if (!params) {
    phase = "need_link";
    render();
    return;
  }

  // Drop the secret from the address bar and the history entry as soon as it is
  // read. It is already in memory; leaving it on screen only exposes it to
  // whoever glances at the phone.
  history.replaceState(null, "", location.pathname);

  phase = "starting";
  render();

  try {
    camera = await openCamera();
  } catch {
    phase = "error";
    message = "Camera access is required to scan. Allow it and reload.";
    render();
    return;
  }

  try {
    decoder = await createDecoder();
  } catch {
    phase = "error";
    message = "Could not start the barcode reader on this device.";
    render();
    return;
  }

  connectRelay(params.sessionId, params.pairToken);
}

function connectRelay(sessionId: string, pairToken: string): void {
  client = new RelayClient({
    wsUrl: wsUrlFromLocation(),
    sessionId,
    token: pairToken,
    role: "scanner",
    onMessage: handleMessage,
    onStatus: (status) => {
      connection = status;
      updateBar();
    },
    onTerminal: (code) => {
      stopScanning();
      phase = "ended";
      message =
        code === "already_paired"
          ? "Another phone is already connected to this computer."
          : code === "session_ended"
            ? "Session ended. Scan another computer to continue."
            : "This is not a valid scanner session.";
      render();
    },
  });
  client.connect();
}

function handleMessage(msg: ServerMessage): void {
  switch (msg.type) {
    case "hello_ok":
      if (msg.scannerToken) {
        // The pairToken we joined with is now spent. Reconnects must present the
        // issued scannerToken instead.
        client?.setToken(msg.scannerToken);
      }
      if (phase !== "scanning") {
        phase = "scanning";
        render();
        beginScanLoop();
        vibrate(30);
      }
      break;

    case "scan_ack":
      if (pending && pending.state === "sending") settlePending("sent");
      break;

    case "error":
      if (pending && pending.state === "sending") {
        settlePending("failed", msg.message);
      }
      break;

    case "receiver_disconnected":
      updateBar("Computer offline");
      break;

    case "receiver_connected":
      updateBar();
      break;

    default:
      break;
  }
}

/* ------------------------------------------------------------------ */
/* Scanning                                                            */
/* ------------------------------------------------------------------ */

function beginScanLoop(): void {
  if (!decoder || !video || mode !== "code") return;
  const interval = decoder.intervalMs;
  const generation = scanGeneration;

  const tick = async (): Promise<void> => {
    if (generation !== scanGeneration || phase !== "scanning" || !decoder || !video) return;

    if (video.readyState >= video.HAVE_CURRENT_DATA) {
      try {
        const found = await decoder.detect(video);
        // A detect started before the loop was stopped can still resolve after
        // it. Without this, switching to text mode could send one last barcode
        // the user had already stopped aiming at, and switching back would leave
        // two loops running.
        if (generation !== scanGeneration) return;

        if (found.length === 0) {
          emptyFrames += 1;
          // The code left the frame, so an identical value is now a deliberate
          // re-scan rather than the same barcode firing repeatedly.
          if (emptyFrames >= FRAMES_CLEAR_TO_RESET) lastSentValue = null;
        } else {
          emptyFrames = 0;
          const first = found[0];
          if (first) onDecoded(first.value, first.format);
        }
      } catch {
        // A single bad frame is not worth surfacing; the next one is 100ms away.
      }
    }
    scanTimer = window.setTimeout(() => void tick(), interval);
  };

  void tick();
}

/** Halts decoding without touching the camera, so text mode can reuse the stream. */
function stopScanLoop(): void {
  scanGeneration += 1;
  if (scanTimer !== null) window.clearTimeout(scanTimer);
  scanTimer = null;
}

function stopScanning(): void {
  stopScanLoop();
  reader?.destroy();
  reader = null;
  camera?.stop();
  camera = null;
}

function onDecoded(value: string, format: string): void {
  const now = Date.now();
  if (value === lastSentValue && now - lastSentAt < DUPLICATE_WINDOW_MS) return;
  if (pending?.state === "awaiting_confirm") return;

  lastSentValue = value;
  lastSentAt = now;

  if (confirmBeforeSending()) {
    pending = { value, format, state: "awaiting_confirm", timer: null };
    vibrate(20);
    renderResult();
    return;
  }

  sendScan(value, format);
}

function sendScan(value: string, format: string): void {
  const id = crypto.randomUUID();
  pending = { value, format, state: "sending", timer: null };

  const ok = client?.send({
    type: "scan",
    id,
    value,
    format,
    ts: new Date().toISOString(),
  });

  if (!ok) {
    settlePending("failed", "Not delivered. Reconnecting…");
    return;
  }

  // Success is shown on the relay's ack, never on local decode. A green flash
  // for a product key the PC never received would be the worst lie this app
  // could tell. See docs/ui-spec.md#send-behaviour.
  pending.timer = window.setTimeout(() => {
    if (pending?.state === "sending") settlePending("failed", "Not delivered.");
  }, ACK_TIMEOUT_MS);

  renderResult();
}

function settlePending(state: "sent" | "failed", note?: string): void {
  if (!pending) return;
  if (pending.timer !== null) window.clearTimeout(pending.timer);
  pending.timer = null;
  pending.state = state;

  if (state === "sent") {
    deliveredCount += 1;
    updateBar();
    vibrate(30);
    flashHit();
  } else {
    vibrate([40, 60, 40]);
    // A failed send must not suppress an immediate retry of the same code.
    lastSentValue = null;
    if (note) message = note;
  }
  renderResult();
}

/* ------------------------------------------------------------------ */
/* Text capture                                                        */
/* ------------------------------------------------------------------ */

/**
 * Text capture is deliberately not the scanning loop with a different engine.
 *
 * A barcode decode either succeeds exactly or fails; a transcription is a
 * reading, and a wrong character in a product key is worse than no product key.
 * So this mode never fires on its own: the user frames the label, captures,
 * and picks the line. The line they tap is the string that is sent.
 */
function setMode(next: Mode): void {
  if (mode === next) return;
  mode = next;

  clearCapture();
  pending = null;
  lastSentValue = null;

  stopScanLoop();
  if (mode === "code") {
    beginScanLoop();
  } else {
    // Reading a sixth of the frame height means every pixel in that strip is a
    // pixel of glyph, so it is worth the frame rate to ask for more of them.
    void camera?.raiseResolution();
    void camera?.focusContinuously();
    void ensureReader();
  }

  renderPanel();
  updateViewport();
}

/** Drops the candidates and unfreezes the preview. */
function clearCapture(): void {
  candidates = null;
  reading = false;
  void video?.play().catch(() => undefined);
}

async function ensureReader(): Promise<void> {
  if (reader || readerLoading) return;

  readerLoading = true;
  readerFailed = false;
  readerProgress = textReaderIsNative() ? null : 0;
  renderPanel();

  try {
    reader = await createTextReader((fraction) => {
      readerProgress = fraction;
      updateReaderProgress();
    });
  } catch {
    // The reason stays here. It would be an engine string at best and something
    // derived from the page at worst, and neither belongs in front of the user.
    readerFailed = true;
  } finally {
    readerLoading = false;
    readerProgress = null;
    renderPanel();
  }
}

/**
 * Cut the capture band out of the live frame, at full stream resolution.
 *
 * The rectangle here and the one drawn over the preview are both derived from
 * `CAPTURE_BAND`, and the preview is letterboxed so the frame is shown whole.
 * That is what lets the UI promise that what is inside the brackets is what gets
 * read — if these two ever drift apart, the phone is lying about what it saw.
 */
function cropBand(source: HTMLVideoElement): HTMLCanvasElement | null {
  const width = source.videoWidth;
  const height = source.videoHeight;
  if (width === 0 || height === 0) return null;

  const sw = Math.round(width * CAPTURE_BAND.w);
  const sh = Math.round(height * CAPTURE_BAND.h);
  if (sw === 0 || sh === 0) return null;

  // A local: read once, never uploaded, dropped when the capture returns.
  // Recognition runs entirely on the device.
  const canvas = document.createElement("canvas");
  canvas.width = sw;
  canvas.height = sh;
  canvas
    .getContext("2d")
    ?.drawImage(
      source,
      Math.round(width * CAPTURE_BAND.x),
      Math.round(height * CAPTURE_BAND.y),
      sw,
      sh,
      0,
      0,
      sw,
      sh,
    );
  return canvas;
}

async function capture(): Promise<void> {
  if (!reader || !video || reading) return;

  const band = cropBand(video);
  if (!band) return;

  // Freeze the preview on the captured frame, so what the engine read and what
  // the user is looking at are the same picture.
  video.pause();

  candidates = null;
  reading = true;
  pending = null;
  renderPanel();

  let found: TextCandidate[] = [];
  try {
    found = await reader.read(band);
  } catch {
    found = [];
  }

  reading = false;

  // Switching back to codes mid-read cancels the capture rather than dropping a
  // stale candidate list into a panel that has moved on.
  if (mode !== "text") return;

  candidates = found;
  renderPanel();
  if (found.length > 0) vibrate(20);
}

/**
 * Send a line the user chose.
 *
 * Choosing it *is* the confirmation, so this does not go through the duplicate
 * suppression the scanning loop needs — tapping the same line twice is a
 * deliberate resend, not a camera firing repeatedly at one barcode.
 */
function pickCandidate(value: string): void {
  if (confirmBeforeSending()) {
    pending = { value, format: OCR_FORMAT, state: "awaiting_confirm", timer: null };
    vibrate(20);
    renderResult();
    return;
  }
  sendScan(value, OCR_FORMAT);
}

function vibrate(pattern: number | number[]): void {
  if ("vibrate" in navigator) navigator.vibrate(pattern);
}

function flashHit(): void {
  const viewport = root!.querySelector(".viewport");
  if (!viewport) return;
  viewport.classList.remove("hit");
  // Force a reflow so the animation restarts on consecutive scans.
  void (viewport as HTMLElement).offsetWidth;
  viewport.classList.add("hit");
  window.setTimeout(() => viewport.classList.remove("hit"), 340);
}

async function toggleTorch(): Promise<void> {
  if (!camera) return;
  const wanted = !torchOn;
  torchOn = (await camera.setTorch(wanted)) ? wanted : false;
  renderPanel();
}

/**
 * Tap the preview to focus there.
 *
 * Continuous autofocus hunts on a flat label with little contrast, and on a
 * product key the difference between focused and nearly-focused is the
 * difference between the right string and a wrong one. Naming the point ends the
 * hunt. The ring is drawn where the finger went so the tap is visibly doing
 * something even on devices that ignore the request.
 */
async function focusTap(event: PointerEvent): Promise<void> {
  const viewport = root!.querySelector<HTMLElement>(".viewport");
  if (!viewport || !camera) return;

  const box = viewport.getBoundingClientRect();
  const x = (event.clientX - box.left) / box.width;
  const y = (event.clientY - box.top) / box.height;
  if (x < 0 || x > 1 || y < 0 || y > 1) return;

  const ring = el("div", { class: "focus-ring" });
  ring.style.left = `${event.clientX - box.left}px`;
  ring.style.top = `${event.clientY - box.top}px`;
  viewport.append(ring);
  window.setTimeout(() => ring.remove(), 700);

  await camera.focusAt(x, y);
}

/* ------------------------------------------------------------------ */
/* Render                                                              */
/* ------------------------------------------------------------------ */

function statusText(): string {
  if (connection === "open") return "Computer connected";
  if (connection === "closed") return "Disconnected";
  return "Connecting…";
}

function updateBar(override?: string): void {
  const text = root!.querySelector<HTMLElement>(".bar .text");
  const dot = root!.querySelector<HTMLElement>(".bar .dot");
  const count = root!.querySelector<HTMLElement>(".bar .count");
  if (text) text.textContent = override ?? statusText();
  if (dot) {
    dot.className =
      connection === "open" ? "dot dot--ok" : "dot dot--danger dot--pulse";
  }
  if (count) {
    count.textContent =
      deliveredCount === 0
        ? ""
        : `${deliveredCount} ${deliveredCount === 1 ? "scan" : "scans"}`;
  }
}

/** The sweep claims the decoder is sampling, which is only true in code mode. */
function updateViewport(): void {
  const viewport = root!.querySelector<HTMLElement>(".viewport");
  viewport?.classList.toggle("viewport--text", mode === "text");
  updateBandGeometry();
}

/**
 * How much of the frame's height text mode puts on screen.
 *
 * Not the whole frame. A landscape camera frame shown whole inside a portrait
 * viewport is a thin strip with black above and below it, and the band inside
 * that strip ends up too small to judge focus by — which is the one thing the
 * preview is for here. Showing the middle half doubles it and still leaves
 * generous room above and below the band for aiming.
 */
const TEXT_VIEW_FRACTION = 0.5;

/**
 * Size the text-mode preview and lay the brackets over exactly the pixels the
 * capture will crop.
 *
 * The full width is always visible — a product key is wide, and under the
 * full-bleed `cover` used for codes both ends of it sit outside the preview. So
 * the viewport takes the frame's width and a slice of its height, and the band
 * is placed within that slice.
 *
 * The drawn rectangle and the cropped one both come from `CAPTURE_BAND`. If they
 * ever drift apart the phone is lying about what it read, so this deliberately
 * derives one from the other rather than repeating the numbers in CSS.
 *
 * Geometry depends only on the viewport's *width*, never its height, so the
 * panel growing a candidate list underneath cannot move the brackets.
 */
function updateBandGeometry(): void {
  const viewport = root!.querySelector<HTMLElement>(".viewport");
  const band = root!.querySelector<HTMLElement>(".band");
  if (!viewport || !band || !video) return;

  if (mode !== "text") {
    viewport.style.removeProperty("height");
    video.style.removeProperty("height");
    video.style.removeProperty("top");
    return;
  }

  const frameWidth = video.videoWidth;
  const frameHeight = video.videoHeight;
  const width = viewport.clientWidth;
  if (frameWidth === 0 || frameHeight === 0 || width === 0) return;

  // The preview renders at full width and its natural shape; the viewport shows
  // a centred slice of it.
  const renderedHeight = (width * frameHeight) / frameWidth;
  const visibleHeight = renderedHeight * TEXT_VIEW_FRACTION;

  viewport.style.height = `${visibleHeight}px`;
  video.style.height = `${renderedHeight}px`;
  video.style.top = `${-(renderedHeight - visibleHeight) / 2}px`;

  // Frame fraction where the visible slice starts, so band coordinates can be
  // rebased from the whole frame onto the part of it that is on screen.
  const firstVisible = (1 - TEXT_VIEW_FRACTION) / 2;

  band.style.left = `${CAPTURE_BAND.x * 100}%`;
  band.style.width = `${CAPTURE_BAND.w * 100}%`;
  band.style.top = `${((CAPTURE_BAND.y - firstVisible) / TEXT_VIEW_FRACTION) * 100}%`;
  band.style.height = `${(CAPTURE_BAND.h / TEXT_VIEW_FRACTION) * 100}%`;
}

function readerStatusText(): string {
  if (readerProgress === null) return "Preparing text capture…";
  return `Getting the text engine ready… ${Math.round(readerProgress * 100)}%`;
}

function updateReaderProgress(): void {
  const node = root!.querySelector<HTMLElement>(".panel .loading");
  if (node) node.textContent = readerStatusText();
}

function renderResult(): void {
  const container = root!.querySelector<HTMLElement>(".result");
  if (!container) return;

  if (!pending) {
    container.classList.remove("show");
    return;
  }

  const info = recognise(pending.value);
  container.classList.add("show");
  container.replaceChildren(
    el("div", { class: "label", text: info.label }),
    el("div", { class: "value", text: info.display }),
    el("div", {
      // Green is reserved for an acked scan. "Sending…" and "Ready to send" are
      // neutral, so a glance at the colour alone can never read as delivered.
      class:
        pending.state === "failed"
          ? "state failed"
          : pending.state === "sent"
            ? "state"
            : "state pending",
      text:
        pending.state === "sent"
          ? "Sent"
          : pending.state === "sending"
            ? "Sending…"
            : pending.state === "awaiting_confirm"
              ? "Ready to send"
              : (message || "Not delivered."),
    }),
    ...(pending.state === "awaiting_confirm"
      ? [
          el("div", { class: "controls" }, [
            el("button", {
              class: "primary",
              text: "Send",
              on: {
                click: () => {
                  const current = pending;
                  if (current) sendScan(current.value, current.format);
                },
              },
            }),
            el("button", {
              text: "Discard",
              on: {
                click: () => {
                  pending = null;
                  lastSentValue = null;
                  renderResult();
                },
              },
            }),
          ]),
        ]
      : pending.state === "failed"
        ? [
            el("div", { class: "controls" }, [
              el("button", {
                class: "primary",
                text: "Retry",
                on: {
                  click: () => {
                    const current = pending;
                    if (current) sendScan(current.value, current.format);
                  },
                },
              }),
            ]),
          ]
        : []),
  );
}

function render(): void {
  root!.replaceChildren();

  if (phase === "need_link") {
    const input = el("input", {
      class: "paste",
      attrs: {
        type: "url",
        inputmode: "url",
        placeholder: "Paste the pairing link",
        "aria-label": "Pairing link",
        autocomplete: "off",
        spellcheck: "false",
      },
    });
    root!.append(
      el("div", { class: "screen" }, [
        el("h1", { text: "Scan computer QR" }),
        el("p", {
          text: "Open this page by scanning the QR code shown on the computer.",
        }),
        input,
        el("div", { class: "controls" }, [
          el("button", {
            class: "primary",
            text: "Connect",
            on: {
              click: () => {
                const hash = input.value.includes("#")
                  ? input.value.slice(input.value.indexOf("#"))
                  : input.value;
                if (parsePairFragment(hash)) {
                  location.hash = hash;
                  location.reload();
                } else {
                  message = "This is not a valid scanner session.";
                  render();
                }
              },
            },
          }),
        ]),
        message ? el("p", { class: "error", text: message }) : el("span"),
      ]),
    );
    return;
  }

  if (phase === "starting") {
    root!.append(
      el("div", { class: "screen" }, [
        el("h1", { text: "Connecting…" }),
        el("p", { text: "Starting the camera." }),
      ]),
    );
    return;
  }

  if (phase === "ended" || phase === "error") {
    root!.append(
      el("div", { class: "screen" }, [
        el("h1", { text: phase === "ended" ? "Session ended" : "Cannot scan" }),
        el("p", { class: phase === "error" ? "error" : "", text: message }),
        el("div", { class: "controls" }, [
          el("button", {
            class: "primary",
            text: "Scan another computer",
            on: { click: () => location.reload() },
          }),
        ]),
      ]),
    );
    return;
  }

  /* --- scanning --- */
  video = el("video", {
    attrs: { playsinline: "", autoplay: "", muted: "" },
  }) as HTMLVideoElement;
  video.muted = true;
  if (camera) video.srcObject = camera.stream;
  void video.play().catch(() => undefined);

  // The band has to be re-measured whenever the displayed frame changes shape:
  // when the stream first arrives, and when text mode raises the resolution.
  // Rotation is handled by the window listener in init(), which outlives this
  // element — registering it here would add one per render.
  video.addEventListener("loadedmetadata", updateBandGeometry);
  video.addEventListener("resize", updateBandGeometry);

  root!.append(
    el("div", { class: "bar" }, [
      el("span", { class: "dot dot--ok" }),
      el("span", { class: "text", text: statusText() }),
      el("span", { class: "spacer" }),
      el("span", { class: "count" }),
    ]),
    el(
      "div",
      { class: "viewport", on: { pointerdown: (e) => void focusTap(e as PointerEvent) } },
      [
        video,
        el("div", { class: "reticle", attrs: { "aria-hidden": "true" } }, [
          el("span", { class: "corner tl" }),
          el("span", { class: "corner tr" }),
          el("span", { class: "corner bl" }),
          el("span", { class: "corner br" }),
          el("span", { class: "sweep" }),
        ]),
        // The region text capture reads. Shown only in text mode, where it is a
        // boundary rather than a hint: what falls outside it is not read.
        el("div", { class: "band", attrs: { "aria-hidden": "true" } }, [
          el("span", { class: "band-corner tl" }),
          el("span", { class: "band-corner tr" }),
          el("span", { class: "band-corner bl" }),
          el("span", { class: "band-corner br" }),
        ]),
        el("div", { class: "flash" }),
        // Decoration on a state the panel below also states in words.
        el("div", { class: "check", attrs: { "aria-hidden": "true" }, text: "✓" }),
      ],
    ),
    el("div", { class: "panel" }),
  );

  updateBar();
  updateViewport();
  renderPanel();
}

/**
 * The panel is rebuilt on its own rather than through `render()`, because a full
 * re-render replaces the `<video>` element — which would re-mount the camera and
 * throw away a frozen capture every time the user switched mode or a candidate
 * arrived.
 */
function renderPanel(): void {
  const panel = root!.querySelector<HTMLElement>(".panel");
  if (!panel) return;

  const confirmOn = confirmBeforeSending();

  panel.replaceChildren(
    el("div", { class: "modes", attrs: { role: "group", "aria-label": "Capture mode" } }, [
      modeButton("code", "Codes"),
      modeButton("text", "Text"),
    ]),
    ...(mode === "code" ? codeSection() : textSection()).filter((node) => node !== null),
    el("div", { class: "controls" }, [
      el("button", {
        class: torchOn ? "on" : "",
        text: "Light",
        on: { click: () => void toggleTorch() },
      }),
      el("button", {
        class: confirmOn ? "on" : "",
        text: confirmOn ? "Confirm: on" : "Confirm: off",
        on: {
          click: () => {
            localStorage.setItem(CONFIRM_PREF_KEY, String(!confirmOn));
            renderPanel();
          },
        },
      }),
      el("button", {
        text: "Disconnect",
        on: {
          click: () => {
            client?.send({ type: "leave" });
            client?.stop();
            stopScanning();
            phase = "ended";
            message = "Disconnected.";
            render();
          },
        },
      }),
    ]),
  );

  renderResult();
}

function modeButton(value: Mode, label: string): HTMLElement {
  const active = mode === value;
  return el("button", {
    class: active ? "mode mode--on" : "mode",
    attrs: { "aria-pressed": String(active) },
    text: label,
    on: { click: () => setMode(value) },
  });
}

function codeSection(): Node[] {
  return [
    el("p", { text: "Point the camera at a barcode or QR code" }),
    el("div", { class: "result" }),
  ];
}

/**
 * Every branch here ends in either a capture action or a plain sentence about
 * why there is not one. Text capture is the fallback mode, so a dead end in it
 * must never look like the scanner itself has broken.
 */
function textSection(): (Node | null)[] {
  const result = el("div", { class: "result" });

  if (readerFailed) {
    return [
      el("p", { class: "error", text: "Text capture could not start on this device." }),
      result,
      el("div", { class: "controls" }, [
        el("button", {
          class: "primary",
          text: "Try again",
          on: {
            click: () => {
              readerFailed = false;
              void ensureReader();
            },
          },
        }),
      ]),
    ];
  }

  if (readerLoading || !reader) {
    return [el("p", { class: "loading", text: readerStatusText() }), result];
  }

  if (reading) {
    return [el("p", { class: "loading", text: "Reading the text…" }), result];
  }

  if (candidates === null) {
    return [
      el("p", { text: "Fit one line inside the brackets, then capture" }),
      result,
      el("div", { class: "controls" }, [
        el("button", {
          class: "primary",
          text: "Capture text",
          on: { click: () => void capture() },
        }),
      ]),
    ];
  }

  const retake = el("div", { class: "controls" }, [
    el("button", {
      text: "Capture again",
      on: {
        click: () => {
          pending = null;
          clearCapture();
          renderPanel();
        },
      },
    }),
  ]);

  if (candidates.length === 0) {
    return [
      el("p", { text: "No text found. Move closer, hold steady, and try again." }),
      result,
      retake,
    ];
  }

  // Nothing the engine read survived being read again at a different scale, so
  // there is no agreement to rank on and the list is guesswork. Say that rather
  // than letting noise sit under "tap the value to send" as if it were an answer.
  const noAgreement = candidates.every((candidate) => candidate.matched < 2);

  return [
    result,
    noAgreement
      ? el("p", {
          class: "warn",
          text: "Nothing read consistently. Fill the brackets with the line, tap to focus, and capture again.",
        })
      : null,
    // The tap is the confirmation, so the label has to say what it commits to.
    el("div", { class: "label", text: "Tap the value to send" }),
    el(
      "div",
      { class: "candidates" },
      candidates.map((candidate) => {
        const unanimous = candidate.matched === candidate.of;
        return el(
          "button",
          { class: "candidate", on: { click: () => pickCandidate(candidate.value) } },
          [
            // textContent, like everything else here. Read off a camera or not,
            // this string is never parsed as markup.
            el("span", { class: "candidate-value", text: candidate.value }),
            el("span", {
              // How many independent reads produced this exact string. It is a
              // far better guide than the engine's own confidence score, which
              // it reports just as brightly for a line it got wrong. Amber when
              // the reads disagreed; never green, which means delivered.
              class: unanimous ? "candidate-agreement" : "candidate-agreement doubtful",
              text: `${candidate.matched}/${candidate.of}`,
            }),
          ],
        );
      }),
    ),
    retake,
  ];
}

function setMeta(name: string, content: string): void {
  let tag = document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`);
  if (!tag) {
    tag = document.createElement("meta");
    tag.name = name;
    document.head.append(tag);
  }
  tag.content = content;
}

/**
 * The shell in index.html stays zoomable for the receiver. The scanner is a
 * full-bleed camera view where pinch-zoom fights aiming, so it pins the scale
 * here rather than forcing that on every visitor.
 *
 * Colour scheme and theme colour are already dark in the shell — both roles are.
 */
function mountShell(): void {
  setMeta(
    "viewport",
    "width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover",
  );
}

/** Called by the router in ../main.ts once the scanner role is chosen. */
export function init(): void {
  mountShell();

  // Releasing the camera when the page goes away matters on a phone: a live
  // capture indicator on someone's device after they think they are done is both
  // a battery drain and a trust problem.
  window.addEventListener("pagehide", () => {
    client?.stop();
    stopScanning();
  });

  window.addEventListener("resize", updateBandGeometry);

  void start();
}
