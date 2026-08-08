import {
  RelayClient,
  type ConnectionStatus,
  type CreateSessionResponse,
  type ServerMessage,
} from "@barcode/protocol";
import {
  clearSignal,
  isForeground,
  notifyScan,
  onForeground,
  requestNotificationPermission,
  signalArrival,
} from "./attention.js";
import { copyText } from "./clipboard.js";
import { clear, el, formatAge, formatCountdown, formatSymbology } from "../dom.js";
import { renderQr } from "./qr.js";
import "./style.css";

const MAX_RECENT = 5;
const STORAGE_KEY = "barcode.session";

interface Scan {
  id: string;
  value: string;
  format: string;
  /** Local arrival time. Drives the age caption; never sent, never stored. */
  at: number;
}

interface StoredSession {
  sessionId: string;
  receiverToken: string;
  wsUrl: string;
}

type Phase = "handoff" | "creating" | "active" | "ended" | "fatal";

interface State {
  phase: Phase;
  connection: ConnectionStatus;
  scannerPresent: boolean;
  scannerLabel: string | undefined;
  /** Non-null only while a pairing QR should be on screen. */
  pairUrl: string | null;
  expiresAt: number | null;
  /**
   * How much time the countdown started with, so the bar has a denominator.
   * The relay only ever tells us when a session expires, not how long it was
   * granted, so "full" is defined as whatever remained when we first heard.
   */
  countdownWindowMs: number | null;
  scans: Scan[];
  toast: string;
  message: string;
}

const state: State = {
  phase: "creating",
  connection: "connecting",
  scannerPresent: false,
  scannerLabel: undefined,
  pairUrl: null,
  expiresAt: null,
  countdownWindowMs: null,
  scans: [],
  toast: "",
  message: "",
};

const root = document.querySelector<HTMLElement>("#app");
if (!root) throw new Error("missing #app");

let client: RelayClient | null = null;
/** Set when a scan lands while the tab is backgrounded; copied on focus return. */
let pendingCopy: string | null = null;
let selectOnNextRender = false;

/* ------------------------------------------------------------------ */
/* Session bootstrap                                                   */
/* ------------------------------------------------------------------ */

function readStored(): StoredSession | null {
  // sessionStorage, never localStorage: the credential should die with the tab,
  // which is exactly the session's intended lifetime.
  const raw = sessionStorage.getItem(STORAGE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredSession>;
    if (!parsed.sessionId || !parsed.receiverToken || !parsed.wsUrl) return null;
    return parsed as StoredSession;
  } catch {
    return null;
  }
}

function store(session: StoredSession): void {
  sessionStorage.setItem(STORAGE_KEY, JSON.stringify(session));
}

function forgetStored(): void {
  sessionStorage.removeItem(STORAGE_KEY);
}

async function createSession(): Promise<CreateSessionResponse> {
  // No content-type header: this POST carries no body, and declaring a JSON one
  // makes Fastify reject the request with 400 before the route ever runs.
  const response = await fetch("/api/session", {
    method: "POST",
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`session_create_failed_${response.status}`);
  return (await response.json()) as CreateSessionResponse;
}

async function start(): Promise<void> {
  state.phase = "creating";
  state.message = "";
  render();

  const existing = readStored();
  if (existing) {
    // A refresh or crash recovery: rejoin rather than orphaning the phone.
    connect(existing, null);
    return;
  }

  try {
    const created = await createSession();
    const session: StoredSession = {
      sessionId: created.sessionId,
      receiverToken: created.receiverToken,
      wsUrl: created.wsUrl,
    };
    store(session);
    connect(session, created.pairUrl);
  } catch {
    state.phase = "fatal";
    state.message = "Could not reach the server. Check the internet connection on this computer.";
    render();
  }
}

function connect(session: StoredSession, pairUrl: string | null): void {
  state.pairUrl = pairUrl;

  client = new RelayClient({
    wsUrl: session.wsUrl,
    sessionId: session.sessionId,
    token: session.receiverToken,
    role: "receiver",
    onMessage: handleMessage,
    onStatus: (status) => {
      state.connection = status;
      if (state.phase === "creating" && status === "open") state.phase = "active";
      render();
    },
    onTerminal: (code) => {
      forgetStored();
      if (code === "session_ended") {
        state.phase = "ended";
        state.message = "Session ended.";
      } else {
        // The stored session is gone: expired, or the server restarted.
        state.phase = "ended";
        state.message = "This session is no longer available.";
      }
      render();
    },
  });
  client.connect();
}

/* ------------------------------------------------------------------ */
/* Messages                                                            */
/* ------------------------------------------------------------------ */

function handleMessage(message: ServerMessage): void {
  switch (message.type) {
    case "hello_ok": {
      state.phase = "active";
      state.expiresAt = Date.parse(message.expiresAt);
      state.countdownWindowMs = Math.max(1000, state.expiresAt - Date.now());
      state.scannerPresent = message.peerConnected;
      // After a refresh we hold no pairing token, and the old one may already be
      // spent. Ask for a fresh one rather than showing a QR that cannot work.
      if (!message.peerConnected && state.pairUrl === null) {
        client?.send({ type: "repair" });
      }
      break;
    }

    case "pair_token":
      state.pairUrl = message.pairUrl;
      break;

    case "scanner_connected":
      state.scannerPresent = true;
      state.scannerLabel = message.label;
      // The QR must leave the screen the moment it is spent — it should not sit
      // visible while the technician works. See docs/security.md#threat-model.
      state.pairUrl = null;
      state.toast = "";
      break;

    case "scanner_disconnected":
      state.scannerPresent = false;
      state.scannerLabel = undefined;
      break;

    case "scan":
      acceptScan({
        id: message.id,
        value: message.value,
        format: message.format,
        at: Date.now(),
      });
      return;

    case "error":
      state.toast = "";
      state.message = message.message;
      break;

    default:
      break;
  }
  render();
}

function acceptScan(scan: Scan): void {
  // The relay flushes buffered scans on reconnect, so a duplicate id is expected
  // rather than exceptional.
  if (state.scans.some((existing) => existing.id === scan.id)) return;

  state.scans = [scan, ...state.scans].slice(0, MAX_RECENT);
  state.message = "";

  if (isForeground()) {
    state.toast = "";
    selectOnNextRender = true;
  } else {
    pendingCopy = scan.value;
    signalArrival(scan.value);
    notifyScan();
  }
  render();
}

/** Focus came back and a scan is waiting: this is the closest thing to auto-copy. */
onForeground(() => {
  clearSignal();
  if (pendingCopy === null) return;
  const value = pendingCopy;
  pendingCopy = null;

  void copyText(value).then((ok) => {
    state.toast = ok ? "Copied automatically" : "";
    selectOnNextRender = true;
    render();
  });
});

/* ------------------------------------------------------------------ */
/* Actions                                                             */
/* ------------------------------------------------------------------ */

function copyScan(value: string, label = "Copied"): void {
  void copyText(value).then((ok) => {
    state.toast = ok ? label : "Press Ctrl+C to copy";
    selectOnNextRender = !ok;
    render();
    window.setTimeout(() => {
      if (state.toast === label) {
        state.toast = "";
        render();
      }
    }, 1500);
  });
}

function clearLatest(): void {
  state.scans = state.scans.slice(1);
  state.toast = "";
  render();
}

function endSession(): void {
  client?.send({ type: "end_session" });
  forgetStored();
  state.phase = "ended";
  state.message = "Session ended.";
  render();
}

function pairAnotherPhone(): void {
  requestNotificationPermission();
  client?.send({ type: "repair" });
  state.scannerPresent = false;
  state.scannerLabel = undefined;
  state.pairUrl = null;
  render();
}

async function startFresh(): Promise<void> {
  client?.stop();
  client = null;
  forgetStored();
  state.scans = [];
  state.scannerPresent = false;
  state.pairUrl = null;
  state.expiresAt = null;
  state.countdownWindowMs = null;
  state.toast = "";
  await start();
}

/* ------------------------------------------------------------------ */
/* Keyboard                                                            */
/* ------------------------------------------------------------------ */

// Ctrl/Cmd+C is deliberately absent: the value is auto-selected, so the browser's
// own copy already does the right thing. Rebinding it would only break it.
document.addEventListener("keydown", (event) => {
  const target = event.target as HTMLElement | null;
  const typingElsewhere =
    target instanceof HTMLInputElement ||
    (target instanceof HTMLTextAreaElement && !target.readOnly);
  if (typingElsewhere || event.ctrlKey || event.metaKey || event.altKey) return;

  if (event.key === "Escape") {
    state.toast = "";
    state.message = "";
    render();
    return;
  }

  if ((event.key === "Delete" || event.key === "Backspace") && state.scans.length > 0) {
    event.preventDefault();
    clearLatest();
    return;
  }

  const index = Number.parseInt(event.key, 10);
  if (Number.isInteger(index) && index >= 1 && index <= MAX_RECENT) {
    const scan = state.scans[index - 1];
    if (scan) {
      event.preventDefault();
      copyScan(scan.value);
    }
  }
});

/* ------------------------------------------------------------------ */
/* Render                                                              */
/* ------------------------------------------------------------------ */

function statusRow(): HTMLElement {
  if (state.connection === "reconnecting" || state.connection === "connecting") {
    return el("p", { class: "status" }, [
      el("span", { class: "dot dot--warn dot--pulse" }),
      el("span", { text: "Reconnecting…" }),
    ]);
  }
  if (state.scannerPresent) {
    return el("p", { class: "status" }, [
      el("span", { class: "dot dot--ok dot--ring" }),
      el("span", { text: "Scanner connected" }),
    ]);
  }
  if (state.pairUrl) {
    // Amber, like the other not-ready states. A muted grey dot beside the one
    // line the user is actually waiting on reads as disabled rather than pending.
    return el("p", { class: "status" }, [
      el("span", { class: "dot dot--warn dot--pulse" }),
      el("span", { text: "Waiting for scanner…" }),
    ]);
  }
  return el("p", { class: "status" }, [
    el("span", { class: "dot dot--warn dot--pulse" }),
    el("span", { text: "Scanner disconnected" }),
  ]);
}

/**
 * The seven-bar barcode rhythm above the pairing heading. Pure decoration, so it
 * is hidden from assistive tech — the heading below already says what this is.
 */
function barcodeMark(): HTMLElement {
  return el(
    "div",
    { class: "mark", attrs: { "aria-hidden": "true" } },
    Array.from({ length: 7 }, () => el("i")),
  );
}

function scanBlock(scan: Scan): HTMLElement {
  const textarea = el("textarea", {
    class: "value",
    attrs: {
      readonly: "",
      rows: "2",
      spellcheck: "false",
      autocomplete: "off",
      "aria-label": "Last scan",
    },
  });
  // textContent, not innerHTML — see dom.ts.
  textarea.value = scan.value;

  return el("section", { class: "scan", attrs: { "aria-live": "polite" } }, [
    el("div", { class: "head" }, [
      el("span", { class: "label", text: "Last scan" }),
      el("span", { class: "rule" }),
      // Which symbology, and how long ago — enough to tell this scan apart from
      // the one before it without reading the value character by character.
      //
      // The age ticks once a second inside a live region, so it is hidden from
      // assistive tech: announcing "3s ago, 4s ago, 5s ago" over and over would
      // bury the one thing this region exists to announce. The symbology beside
      // it is static and stays readable.
      el("span", { class: "meta" }, [
        document.createTextNode(`${formatSymbology(scan.format)} · `),
        el("span", { class: "age", attrs: { "aria-hidden": "true" }, text: scanAgeText(scan) }),
      ]),
    ]),
    el("div", { class: "value-frame" }, [textarea]),
    el("div", { class: "actions" }, [
      el("button", {
        class: "primary",
        text: "Copy",
        on: { click: () => copyScan(scan.value) },
      }),
      el("button", {
        text: "Copy & clear",
        on: {
          click: () => {
            copyScan(scan.value, "Copied");
            clearLatest();
          },
        },
      }),
      el("button", { text: "Clear", on: { click: clearLatest } }),
    ]),
    el("p", { class: "toast", attrs: { role: "status" }, text: state.toast }),
  ]);
}

function scanAgeText(scan: Scan): string {
  return formatAge(Date.now() - scan.at);
}

function recentBlock(): HTMLElement | null {
  const rest = state.scans.slice(1);
  if (rest.length === 0) return null;

  const items = rest.map((scan, offset) => {
    const position = offset + 2;
    const text = el("span", { class: "text", text: scan.value });
    return el("li", {}, [
      el("span", { class: "index", text: String(position) }),
      text,
      el("button", {
        class: "subtle",
        text: "Copy",
        on: { click: () => copyScan(scan.value) },
      }),
    ]);
  });

  return el("section", { class: "recent" }, [
    el("div", { class: "head" }, [
      el("span", { class: "label", text: "Recent" }),
      el("span", { class: "rule" }),
    ]),
    el("ol", {}, items),
  ]);
}

function render(): void {
  clear(root!);

  if (state.phase === "handoff") {
    // Reached only on a handheld with no pairing link. Showing a QR code here
    // would be a dead end: the thing meant to scan it is the device already
    // looking at it. So explain the handoff instead, and do not create a session
    // — one nobody can pair to just burns the per-IP create limit.
    root!.append(
      el("h1", { attrs: { id: "heading" }, text: "Start on the computer" }),
      el("p", {
        text: "This page receives scans, so it belongs on the computer you want to paste into.",
      }),
      el("p", { class: "label", text: "On that computer, open" }),
      el("p", { class: "origin", text: location.host }),
      el("p", {
        class: "hint",
        text: "Then scan the QR code it shows with this phone.",
      }),
      el("div", { class: "actions" }, [
        // The device guess can be wrong — a tablet at a counter, a phone in
        // desktop mode, a browser reporting an odd viewport. One tap out of it.
        el("button", {
          class: "link",
          text: "Use this device to receive scans anyway",
          on: { click: () => void startFresh() },
        }),
      ]),
    );
    return;
  }

  if (state.phase === "creating") {
    root!.append(
      el("h1", { attrs: { id: "heading" }, text: "Starting session…" }),
      statusRow(),
    );
    return;
  }

  if (state.phase === "fatal" || state.phase === "ended") {
    root!.append(
      el("h1", { attrs: { id: "heading" }, text: state.phase === "ended" ? "Session ended" : "Connection lost" }),
      el("p", { class: state.phase === "fatal" ? "error" : "", text: state.message }),
      el("div", { class: "actions" }, [
        el("button", {
          class: "primary",
          text: "Start a new session",
          on: { click: () => void startFresh() },
        }),
      ]),
    );
    return;
  }

  /* --- active --- */
  const latest = state.scans[0];

  if (state.pairUrl) {
    root!.append(
      barcodeMark(),
      el("h1", { attrs: { id: "heading" }, text: "Connect your scanner" }),
      el("p", { text: "Open the scanner on your phone and scan this code." }),
      // The white plate is a separate element from the QR so the accent halo has
      // something to sit outside of without encroaching on the quiet zone.
      el("div", { class: "qr" }, [el("div", { class: "plate" }, [renderQr(state.pairUrl)])]),
      statusRow(),
    );
  } else {
    // Once the QR is gone the connection state *is* the headline — there is no
    // other subject on the page. Rendering it as a heading and again as a status
    // row underneath says the same four words twice.
    const status = statusRow();
    status.setAttribute("id", "heading");
    status.setAttribute("role", "heading");
    status.setAttribute("aria-level", "1");
    root!.append(status);

    if (state.scannerPresent) {
      if (state.scannerLabel) root!.append(el("p", { class: "device", text: state.scannerLabel }));
    } else {
      root!.append(el("p", { text: "Waiting for reconnection…" }));
    }
  }

  if (state.expiresAt !== null) {
    root!.append(
      el("div", { class: "countdown" }, [
        // The bar is redundant with the text beside it, so it is hidden rather
        // than announced as a second, less precise copy of the same number.
        el("div", { class: "track", attrs: { "aria-hidden": "true" } }, [
          el("div", { class: "fill" }),
        ]),
        el("p", { class: "text" }),
      ]),
    );
    tick();
  }

  if (latest) {
    root!.append(scanBlock(latest));
    const recent = recentBlock();
    if (recent) root!.append(recent);
  } else if (state.scannerPresent) {
    root!.append(el("p", { text: "Scan a barcode or QR code with your phone." }));
  }

  if (state.message) root!.append(el("p", { class: "error", text: state.message }));

  root!.append(
    el("div", { class: "actions" }, [
      el("button", { class: "link", text: "End session", on: { click: endSession } }),
      el("button", {
        class: "link",
        text: "Pair another phone",
        on: { click: pairAnotherPhone },
      }),
    ]),
  );

  if (latest) {
    root!.append(
      el("p", { class: "hint" }, [
        el("kbd", { text: "Ctrl" }),
        document.createTextNode(" + "),
        el("kbd", { text: "C" }),
        document.createTextNode(" copy · "),
        el("kbd", { text: "Del" }),
        document.createTextNode(" clear · "),
        el("kbd", { text: "1–5" }),
        document.createTextNode(" copy recent"),
      ]),
    );
  }

  const valueField = root!.querySelector<HTMLTextAreaElement>("textarea.value");
  if (selectOnNextRender && valueField) {
    selectOnNextRender = false;
    // Selecting rather than copying: the native Ctrl+C then works even when the
    // Clipboard API is unavailable.
    valueField.focus({ preventScroll: true });
    valueField.select();
  }
}

/**
 * The one-second repaint: the session countdown and the age of the latest scan.
 *
 * Both are text nodes inside whatever `render` last produced, so this reaches
 * for them rather than holding references across renders.
 */
function tick(): void {
  const countdownText = root!.querySelector<HTMLElement>(".countdown .text");
  if (countdownText && state.expiresAt !== null) {
    const remaining = Math.max(0, state.expiresAt - Date.now());
    countdownText.textContent = `Session expires in ${formatCountdown(remaining)}`;

    const fill = root!.querySelector<HTMLElement>(".countdown .fill");
    if (fill && state.countdownWindowMs !== null) {
      const fraction = Math.min(1, remaining / state.countdownWindowMs);
      fill.style.width = `${(fraction * 100).toFixed(1)}%`;
    }
  }

  const age = root!.querySelector<HTMLElement>(".scan .age");
  const latest = state.scans[0];
  if (age && latest) age.textContent = scanAgeText(latest);
}

/**
 * The shell in index.html is role-neutral, so the receiver applies its own
 * chrome here. The footnote copy is deliberately not in the HTML: "closing this
 * page ends the session" is true of the computer and wrong on the phone.
 */
function mountShell(): void {
  if (!root) return;
  root.classList.add("card");
  root.setAttribute("aria-labelledby", "heading");
  document.body.append(
    el("p", {
      class: "footnote",
      text: "Scans are relayed, never stored. Closing this page ends the session.",
    }),
  );
}

/**
 * Whether this looks like a device that should be scanning rather than
 * receiving.
 *
 * A capability query, not a user-agent test, and it decides *which screen to
 * open on* — never the role. The role still comes from the pairing fragment
 * alone. A wrong guess costs one tap on the escape hatch in the handoff screen,
 * so this is allowed to be approximate.
 */
function looksHandheld(): boolean {
  return matchMedia("(max-width: 560px) and (pointer: coarse)").matches;
}

/** Called by the router in ../main.ts once the receiver role is chosen. */
export function init(): void {
  mountShell();
  window.setInterval(tick, 1000);

  // A closed tab should not leave the phone paired to a session nobody is watching.
  window.addEventListener("pagehide", () => client?.stop());

  // A handheld that arrived without a pairing link cannot use this page: the
  // device meant to scan the QR is the one already looking at it. Show the
  // handoff instead of a session nobody can pair to. A stored session means the
  // user already chose to receive here, so it is honoured without asking again.
  if (looksHandheld() && readStored() === null) {
    state.phase = "handoff";
    render();
    return;
  }

  void start();
}
