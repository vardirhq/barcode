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
import { clear, el, formatCountdown } from "../dom.js";
import { renderQr } from "./qr.js";
import "./style.css";

const MAX_RECENT = 5;
const STORAGE_KEY = "barcode.session";

interface Scan {
  id: string;
  value: string;
  format: string;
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
  scans: [],
  toast: "",
  message: "",
};

const root = document.querySelector<HTMLElement>("#app");
if (!root) throw new Error("missing #app");

let client: RelayClient | null = null;
let countdownEl: HTMLElement | null = null;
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
      acceptScan({ id: message.id, value: message.value, format: message.format });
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
      el("span", { class: "dot dot--ok" }),
      el("span", { text: "Scanner connected" }),
    ]);
  }
  if (state.pairUrl) {
    return el("p", { class: "status" }, [
      el("span", { class: "dot dot--pulse" }),
      el("span", { text: "Waiting for scanner…" }),
    ]);
  }
  return el("p", { class: "status" }, [
    el("span", { class: "dot dot--warn dot--pulse" }),
    el("span", { text: "Scanner disconnected" }),
  ]);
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


  return el("section", { attrs: { "aria-live": "polite" } }, [
    el("p", { class: "label", text: "Last scan" }),
    textarea,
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
    el("p", { class: "label", text: "Recent" }),
    el("ol", {}, items),
  ]);
}

function render(): void {
  clear(root!);
  countdownEl = null;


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
      el("h1", { attrs: { id: "heading" }, text: "Connect your scanner" }),
      el("div", { class: "qr" }, [renderQr(state.pairUrl)]),
      el("p", { text: "Open the scanner on your phone and scan this code." }),
    );
  } else if (state.scannerPresent) {
    root!.append(
      el("h1", { attrs: { id: "heading" }, text: "Scanner connected" }),
      state.scannerLabel ? el("p", { text: state.scannerLabel }) : el("span"),
    );
  } else {
    root!.append(
      el("h1", { attrs: { id: "heading" }, text: "Scanner disconnected" }),
      el("p", { text: "Waiting for reconnection…" }),
    );
  }

  root!.append(statusRow());

  if (state.expiresAt !== null) {
    countdownEl = el("p", { class: "countdown" });
    root!.append(countdownEl);
    tickCountdown();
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

function tickCountdown(): void {
  if (!countdownEl || state.expiresAt === null) return;
  const remaining = state.expiresAt - Date.now();
  countdownEl.textContent = `Session expires in ${formatCountdown(remaining)}`;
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
  window.setInterval(tickCountdown, 1000);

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
