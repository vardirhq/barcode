import {
  parsePairFragment,
  RelayClient,
  type ConnectionStatus,
  type ServerMessage,
} from "@barcode/protocol";
import { recognise } from "./content.js";
import { createDecoder, type Decoder } from "./decoder.js";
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
let stream: MediaStream | null = null;
let video: HTMLVideoElement | null = null;
let scanTimer: number | null = null;

let pending: Pending | null = null;
let lastSentValue: string | null = null;
let lastSentAt = 0;
let emptyFrames = 0;
let torchOn = false;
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
    await startCamera();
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

async function startCamera(): Promise<void> {
  stream = await navigator.mediaDevices.getUserMedia({
    video: {
      facingMode: { ideal: "environment" },
      width: { ideal: 1280 },
      height: { ideal: 720 },
    },
    audio: false,
  });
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
  if (!decoder || !video) return;
  const interval = decoder.intervalMs;

  const tick = async (): Promise<void> => {
    if (phase !== "scanning" || !decoder || !video) return;

    if (video.readyState >= video.HAVE_CURRENT_DATA) {
      try {
        const found = await decoder.detect(video);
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

function stopScanning(): void {
  if (scanTimer !== null) window.clearTimeout(scanTimer);
  scanTimer = null;
  for (const track of stream?.getTracks() ?? []) track.stop();
  stream = null;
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
  const track = stream?.getVideoTracks()[0];
  if (!track) return;
  try {
    torchOn = !torchOn;
    await track.applyConstraints({
      advanced: [{ torch: torchOn } as MediaTrackConstraintSet],
    });
  } catch {
    torchOn = false;
  }
  renderResult();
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
  if (stream) video.srcObject = stream;
  void video.play().catch(() => undefined);

  const confirmOn = confirmBeforeSending();

  root!.append(
    el("div", { class: "bar" }, [
      el("span", { class: "dot dot--ok" }),
      el("span", { class: "text", text: statusText() }),
      el("span", { class: "spacer" }),
      el("span", { class: "count" }),
    ]),
    el("div", { class: "viewport" }, [
      video,
      el("div", { class: "reticle", attrs: { "aria-hidden": "true" } }, [
        el("span", { class: "corner tl" }),
        el("span", { class: "corner tr" }),
        el("span", { class: "corner bl" }),
        el("span", { class: "corner br" }),
        el("span", { class: "sweep" }),
      ]),
      el("div", { class: "flash" }),
      // Decoration on a state the panel below also states in words.
      el("div", { class: "check", attrs: { "aria-hidden": "true" }, text: "✓" }),
    ]),
    el("div", { class: "panel" }, [
      el("p", { text: "Point the camera at a barcode or QR code" }),
      el("div", { class: "result" }),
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
              render();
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
    ]),
  );

  updateBar();
  renderResult();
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

  void start();
}
