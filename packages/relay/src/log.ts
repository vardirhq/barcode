/**
 * Structured logging with an explicit field allowlist.
 *
 * This is a security control, not a style preference. Scan values, tokens and
 * pairing URLs must never reach a log line, and the cheapest way to guarantee
 * that is to make it a type error: `LogFields` has no field they could occupy,
 * and there is no API here that accepts an arbitrary object.
 *
 * See docs/security.md#logging-rules.
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

/**
 * The complete set of loggable fields. Adding one is a deliberate act — check it
 * against docs/security.md first. Never add `value`, `token`, `url` or `payload`.
 */
export interface LogFields {
  /** Opaque session handle. Grants nothing on its own, safe to log. */
  session?: string;
  role?: "receiver" | "scanner";
  /** Barcode symbology, e.g. CODE_128. Not content. */
  format?: string;
  /** Byte length of a scan value. Not the value. */
  length?: number;
  code?: string;
  reason?: string;
  count?: number;
  ms?: number;
  port?: number;
  status?: number;
}

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function currentLevel(): LogLevel {
  const raw = process.env["LOG_LEVEL"];
  if (raw === "debug" || raw === "info" || raw === "warn" || raw === "error") return raw;
  return "info";
}

const threshold = LEVEL_ORDER[currentLevel()];

function emit(level: LogLevel, event: string, fields: LogFields = {}): void {
  if (LEVEL_ORDER[level] < threshold) return;

  // Built key by key from the allowlist. Never spread a caller's object here —
  // one `...msg` would defeat the entire control.
  const line: Record<string, string | number> = {
    t: new Date().toISOString(),
    level,
    event,
  };
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) line[key] = value as string | number;
  }

  const out = JSON.stringify(line);
  if (level === "error" || level === "warn") process.stderr.write(out + "\n");
  else process.stdout.write(out + "\n");
}

export const log = {
  debug: (event: string, fields?: LogFields) => emit("debug", event, fields),
  info: (event: string, fields?: LogFields) => emit("info", event, fields),
  warn: (event: string, fields?: LogFields) => emit("warn", event, fields),
  error: (event: string, fields?: LogFields) => emit("error", event, fields),
};

/**
 * Log a caught error without letting its message through.
 *
 * An exception thrown while handling a scan can easily carry the scan value in
 * its message; the constructor name is all we are willing to keep.
 */
export function logCaught(event: string, err: unknown, fields?: LogFields): void {
  const name = err instanceof Error ? err.constructor.name : typeof err;
  log.error(event, { ...fields, reason: name });
}
