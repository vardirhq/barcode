import type { Server } from "node:http";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import {
  errorText,
  HANDSHAKE_TIMEOUT_MS,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_MAX_MISSED,
  MAX_FRAME_BYTES,
  parseClientMessage,
  type ErrorCode,
  type Role,
  type ServerMessage,
} from "@barcode/protocol";
import { log, logCaught } from "./log.js";
import type { Peer, SessionStore } from "./sessions.js";

const WS_PATH = "/ws";

interface ConnectionState {
  role: Role | null;
  sessionId: string | null;
  missedPongs: number;
  handshakeTimer: NodeJS.Timeout | null;
}

class SocketPeer implements Peer {
  constructor(private readonly socket: WebSocket) {}

  send(message: ServerMessage): void {
    if (this.socket.readyState !== this.socket.OPEN) return;
    try {
      this.socket.send(JSON.stringify(message));
    } catch (err) {
      // A serialisation or send failure must not surface the message contents.
      logCaught("ws_send_failed", err);
    }
  }

  close(): void {
    try {
      this.socket.close(1000, "session_ended");
    } catch {
      this.socket.terminate();
    }
  }
}

export function attachWebSocketServer(server: Server, store: SessionStore): () => void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });

  server.on("upgrade", (request, socket, head) => {
    // Path only — credentials never ride in the upgrade URL, they arrive in the
    // first frame. See docs/protocol.md#websocket.
    const path = (request.url ?? "").split("?")[0];
    if (path !== WS_PATH) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit("connection", ws, request));
  });

  wss.on("connection", (socket: WebSocket) => {
    const peer = new SocketPeer(socket);
    const state: ConnectionState = {
      role: null,
      sessionId: null,
      missedPongs: 0,
      handshakeTimer: null,
    };

    const fail = (code: ErrorCode): void => {
      peer.send({ type: "error", code, message: errorText(code) });
      socket.close(1008, code);
    };

    state.handshakeTimer = setTimeout(() => {
      if (state.role === null) fail("protocol_error");
    }, HANDSHAKE_TIMEOUT_MS);

    socket.on("pong", () => {
      state.missedPongs = 0;
    });

    socket.on("message", (data: RawData, isBinary: boolean) => {
      if (isBinary) return fail("protocol_error");

      const parsed = parseClientMessage(data.toString());
      if (!parsed.ok) return fail(parsed.code);
      const message = parsed.message;

      /* ---- handshake ---- */
      if (state.role === null) {
        if (message.type !== "hello") return fail("protocol_error");

        const result =
          message.role === "receiver"
            ? store.attachReceiver(message.sessionId, message.token, peer)
            : store.attachScanner(message.sessionId, message.token, peer, message.label);

        if (!result.ok) return fail(result.code);

        state.role = message.role;
        state.sessionId = message.sessionId;
        if (state.handshakeTimer) clearTimeout(state.handshakeTimer);
        state.handshakeTimer = null;

        peer.send({
          type: "hello_ok",
          role: message.role,
          ...(result.scannerToken === undefined
            ? {}
            : { scannerToken: result.scannerToken }),
          expiresAt: result.expiresAt,
          peerConnected: result.peerConnected,
        });

        // Strictly after hello_ok, so the client is handshaked before any scan
        // buffered during its absence arrives.
        if (message.role === "receiver") {
          store.flushPendingScans(message.sessionId, peer);
        }
        return;
      }

      /* ---- post-handshake ---- */
      const sessionId = state.sessionId;
      if (sessionId === null) return fail("protocol_error");

      switch (message.type) {
        case "hello":
          // Re-authenticating on a live socket is not part of the protocol.
          return fail("protocol_error");

        case "scan": {
          if (state.role !== "scanner") return fail("protocol_error");
          const result = store.submitScan(sessionId, peer, message);
          if (!result.ok) {
            peer.send({
              type: "error",
              code: result.code,
              message: errorText(result.code),
              id: message.id,
            });
            return;
          }
          // Ack covers delivered *and* buffered — both mean the relay has taken
          // responsibility for the value.
          peer.send({ type: "scan_ack", id: message.id });
          return;
        }

        case "repair": {
          if (state.role !== "receiver") return fail("protocol_error");
          const result = store.repair(sessionId, peer);
          if (!result.ok) fail(result.code);
          return;
        }

        case "end_session": {
          if (state.role !== "receiver") return fail("protocol_error");
          store.end(sessionId, "ended_by_receiver");
          return;
        }

        case "leave": {
          if (state.role !== "scanner") return fail("protocol_error");
          socket.close(1000, "leave");
          return;
        }
      }
    });

    socket.on("close", () => {
      if (state.handshakeTimer) clearTimeout(state.handshakeTimer);
      if (state.role && state.sessionId) store.detach(state.sessionId, state.role, peer);
    });

    socket.on("error", (err) => {
      logCaught("ws_socket_error", err, {
        ...(state.sessionId ? { session: state.sessionId } : {}),
      });
    });
  });

  // Heartbeat. The interval must stay below any proxy idle timeout in front of
  // the relay, or connections die silently mid-session.
  const heartbeat = setInterval(() => {
    for (const socket of wss.clients) {
      const ws = socket as WebSocket & { __missed?: number };
      ws.__missed = (ws.__missed ?? 0) + 1;
      if (ws.__missed > HEARTBEAT_MAX_MISSED) {
        ws.terminate();
        continue;
      }
      ws.once("pong", () => {
        ws.__missed = 0;
      });
      try {
        ws.ping();
      } catch {
        ws.terminate();
      }
    }
  }, HEARTBEAT_INTERVAL_MS);

  return () => {
    clearInterval(heartbeat);
    for (const socket of wss.clients) socket.terminate();
    wss.close();
    log.info("ws_server_closed");
  };
}
