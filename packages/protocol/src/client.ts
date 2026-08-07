/**
 * Relay WebSocket client, shared verbatim by the receiver and the phone scanner.
 *
 * Both sides need identical reconnect behaviour — a brief signal loss or a screen
 * lock must not force re-pairing — so the logic lives here rather than being
 * written twice and drifting.
 */

import type { ClientMessage, ErrorCode, Role, ServerMessage } from "./messages.js";

export type ConnectionStatus = "connecting" | "open" | "reconnecting" | "closed";

/** Errors after which retrying is pointless: the session or credential is gone. */
const TERMINAL_ERRORS: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  "invalid_session",
  "invalid_token",
  "session_expired",
  "already_paired",
]);

const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 5_000;

export interface RelayClientOptions {
  wsUrl: string;
  sessionId: string;
  token: string;
  role: Role;
  label?: string;
  onMessage: (message: ServerMessage) => void;
  onStatus: (status: ConnectionStatus) => void;
  /** Called once when the client gives up: bad credentials or session over. */
  onTerminal: (code: ErrorCode | "session_ended") => void;
}

export class RelayClient {
  private socket: WebSocket | null = null;
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private token: string;

  constructor(private readonly options: RelayClientOptions) {
    this.token = options.token;
  }

  /**
   * Swap the credential used for future reconnects. The scanner calls this when
   * pairing completes: the single-use pairToken it joined with is already dead,
   * so a reconnect must present the issued scannerToken instead.
   */
  setToken(token: string): void {
    this.token = token;
  }

  connect(): void {
    if (this.stopped) return;
    this.options.onStatus(this.attempt === 0 ? "connecting" : "reconnecting");

    const socket = new WebSocket(this.options.wsUrl);
    this.socket = socket;

    socket.addEventListener("open", () => {
      const hello: ClientMessage = {
        type: "hello",
        role: this.options.role,
        sessionId: this.options.sessionId,
        token: this.token,
        ...(this.options.label === undefined ? {} : { label: this.options.label }),
      };
      socket.send(JSON.stringify(hello));
    });

    socket.addEventListener("message", (event) => {
      let message: ServerMessage;
      try {
        message = JSON.parse(String(event.data)) as ServerMessage;
      } catch {
        return;
      }

      if (message.type === "hello_ok") {
        this.attempt = 0;
        this.options.onStatus("open");
      }

      if (message.type === "error" && TERMINAL_ERRORS.has(message.code)) {
        this.options.onMessage(message);
        this.stop();
        this.options.onTerminal(message.code);
        return;
      }

      if (message.type === "session_ended") {
        this.options.onMessage(message);
        this.stop();
        this.options.onTerminal("session_ended");
        return;
      }

      this.options.onMessage(message);
    });

    socket.addEventListener("close", () => {
      if (this.socket === socket) this.socket = null;
      if (this.stopped) return;
      this.scheduleRetry();
    });

    socket.addEventListener("error", () => {
      // 'close' always follows; retry scheduling happens there so it cannot run twice.
    });
  }

  send(message: ClientMessage): boolean {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.socket) {
      this.socket.close();
      this.socket = null;
    }
    this.options.onStatus("closed");
  }

  private scheduleRetry(): void {
    this.attempt += 1;
    this.options.onStatus("reconnecting");

    // Exponential with jitter, capped. Jitter matters when a relay restart drops
    // every client at once and they would otherwise stampede back in lockstep.
    const capped = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (this.attempt - 1));
    const delay = capped / 2 + Math.random() * (capped / 2);

    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
  }
}
