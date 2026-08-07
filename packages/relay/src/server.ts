import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance } from "fastify";
import { SESSION_CREATES_PER_IP_PER_HOUR, SWEEP_INTERVAL_MS } from "@barcode/protocol";
import type { Config } from "./config.js";
import { log } from "./log.js";
import { WindowedCounter } from "./rate-limit.js";
import { SessionStore } from "./sessions.js";
import { attachWebSocketServer } from "./ws.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");

const RECEIVER_DIST = join(repoRoot, "packages/receiver/dist");
const SCANNER_DIST = join(repoRoot, "packages/scanner-web/dist");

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
    await registerStatic(app);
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
 * The receiver is served at `/`, the phone scanner at `/p/`. The scanner build
 * uses `/p/` as its Vite base so the two asset trees cannot collide.
 */
async function registerStatic(app: FastifyInstance): Promise<void> {
  if (existsSync(RECEIVER_DIST)) {
    await app.register(fastifyStatic, { root: RECEIVER_DIST, prefix: "/" });
  } else {
    log.warn("static_missing", { reason: "receiver_dist" });
  }

  if (existsSync(SCANNER_DIST)) {
    await app.register(fastifyStatic, {
      root: SCANNER_DIST,
      prefix: "/p/",
      decorateReply: false,
    });
    // `/p` without the trailing slash is what the pairing QR actually encodes.
    app.get("/p", async (_request, reply) => reply.redirect("/p/", 301));
  } else {
    log.warn("static_missing", { reason: "scanner_dist" });
  }
}
