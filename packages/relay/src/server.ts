import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance } from "fastify";
import {
  SCANNER_PATH,
  SESSION_CREATES_PER_IP_PER_HOUR,
  SWEEP_INTERVAL_MS,
} from "@barcode/protocol";
import type { Config } from "./config.js";
import { log } from "./log.js";
import { WindowedCounter } from "./rate-limit.js";
import { SessionStore } from "./sessions.js";
import { attachWebSocketServer } from "./ws.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");

const WEB_DIST = join(repoRoot, "packages/web/dist");

export interface BuiltServer {
  app: FastifyInstance;
  store: SessionStore;
  close: () => Promise<void>;
}

export async function buildServer(config: Config): Promise<BuiltServer> {
  const app = Fastify({
    // Fastify's own logger is disabled: its default request logging would record
    // full URLs, and a pairing URL fragment must never reach a log sink. All
    // logging goes through the allowlist in log.ts instead.
    logger: false,
    trustProxy: config.trustProxy,
    bodyLimit: 8 * 1024,
  });

  /**
   * Tolerate `content-type: application/json` with an empty body.
   *
   * Fastify's default parser rejects that combination with a 400 before any route
   * runs, and it is an easy shape for a client to send: no endpoint here takes a
   * request body, so a caller that sets the header out of habit gets a hard
   * failure it cannot see the reason for. It cost the receiver every session it
   * ever tried to create. Malformed JSON is still a 400.
   */
  app.addContentTypeParser<string>(
    "application/json",
    { parseAs: "string" },
    (_request, body, done) => {
      if (body.trim() === "") return done(null, undefined);
      try {
        done(null, JSON.parse(body) as unknown);
      } catch {
        const err = new Error("invalid_json") as Error & { statusCode?: number };
        err.statusCode = 400;
        done(err, undefined);
      }
    },
  );

  const store = new SessionStore({
    publicOrigin: config.publicOrigin,
    wsUrl: config.wsUrl,
    maxSessions: config.maxSessions,
  });

  const ipLimiter = new WindowedCounter(SESSION_CREATES_PER_IP_PER_HOUR, 60 * 60_000);

  app.addHook("onSend", async (_request, reply, payload) => {
    // Receiver pages must never be discoverable.
    reply.header("X-Robots-Tag", "noindex, nofollow, noarchive");
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("X-Frame-Options", "DENY");
    reply.header("Cross-Origin-Opener-Policy", "same-origin");
    // No third-party origins. Anything loaded into the receiver page can read
    // scanned values, so the allowlist is 'self' and nothing else.
    reply.header(
      "Content-Security-Policy",
      [
        "default-src 'self'",
        "script-src 'self' 'wasm-unsafe-eval'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "media-src 'self' blob:",
        "connect-src 'self' ws: wss:",
        "font-src 'self'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
      ].join("; "),
    );
    return payload;
  });

  app.get("/robots.txt", async (_request, reply) => {
    reply.type("text/plain");
    return "User-agent: *\nDisallow: /\n";
  });

  app.get("/healthz", async () => ({ ok: true, sessions: store.size }));

  app.post("/api/session", async (request, reply) => {
    const now = Date.now();
    const ip = request.ip;

    if (!ipLimiter.tryIncrement(ip, now)) {
      log.warn("session_create_rate_limited");
      return reply.code(429).send({ error: "rate_limited" });
    }
    if (store.atCapacity()) {
      log.warn("session_create_rejected", { reason: "at_capacity", count: store.size });
      return reply.code(503).send({ error: "at_capacity" });
    }

    reply.header("Cache-Control", "no-store");
    return store.create();
  });

  if (config.serveStatic) {
    await registerStatic(app, config.staticRoot ?? WEB_DIST);
  }

  await app.ready();
  const closeWs = attachWebSocketServer(app.server, store);

  const sweeper = setInterval(() => {
    store.sweep();
    ipLimiter.sweep(Date.now());
  }, SWEEP_INTERVAL_MS);
  sweeper.unref();

  return {
    app,
    store,
    close: async () => {
      clearInterval(sweeper);
      store.shutdown();
      closeWs();
      await app.close();
    },
  };
}

/**
 * One app, one asset tree, served at both `/` and `/p/`. Which role the page
 * takes is decided in the browser from the pairing fragment — the relay cannot
 * see it, and deliberately does not need to.
 *
 * `/p/` survives as the pairing-QR path for one reason: the Phase 1 Android app
 * registers an intent filter on it, and a filter on the site root would hijack
 * every visit to the origin, including someone opening the receiver on an
 * Android tablet. See docs/architecture.md#single-entry-point.
 *
 * Both paths return the same index.html rather than redirecting, so nothing
 * depends on a browser re-applying the URL fragment across a 3xx.
 */
async function registerStatic(app: FastifyInstance, root: string): Promise<void> {
  if (!existsSync(root)) {
    log.warn("static_missing", { reason: "web_dist" });
    return;
  }

  await app.register(fastifyStatic, { root, prefix: "/" });

  for (const path of [SCANNER_PATH, `${SCANNER_PATH}/`]) {
    app.get(path, async (_request, reply) => reply.sendFile("index.html"));
  }
}
