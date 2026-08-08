import { MAX_CONCURRENT_SESSIONS } from "@barcode/protocol";

export interface Config {
  port: number;
  host: string;
  /** Public origin, used to build pairing URLs and derive the WS endpoint. */
  publicOrigin: string;
  wsUrl: string;
  maxSessions: number;
  /** Serve the built front-end from this process. */
  serveStatic: boolean;
  /**
   * Root of the built front-end. Defaults to `packages/web/dist`; set only for
   * an unusual layout, or by tests that serve a fixture instead of a real build.
   */
  staticRoot: string | undefined;
  /** Trust X-Forwarded-For. Only enable behind a proxy you control. */
  trustProxy: boolean;
}

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = Number.parseInt(env["PORT"] ?? "3000", 10);
  const publicOrigin = stripTrailingSlash(
    env["PUBLIC_ORIGIN"] ?? `http://localhost:${port}`,
  );

  // Same host, same port — one process, one TLS terminator, no CORS.
  const wsUrl = `${publicOrigin.replace(/^http/, "ws")}/ws`;

  return {
    port,
    host: env["HOST"] ?? "0.0.0.0",
    publicOrigin,
    wsUrl,
    maxSessions: Number.parseInt(
      env["MAX_SESSIONS"] ?? String(MAX_CONCURRENT_SESSIONS),
      10,
    ),
    serveStatic: env["SERVE_STATIC"] !== "false",
    staticRoot: env["STATIC_ROOT"],
    trustProxy: env["TRUST_PROXY"] === "true",
  };
}
