import { loadConfig } from "./config.js";
import { log, logCaught } from "./log.js";
import { buildServer } from "./server.js";

const config = loadConfig();
const server = await buildServer(config);

try {
  await server.app.listen({ port: config.port, host: config.host });
  log.info("relay_started", { port: config.port });
} catch (err) {
  logCaught("relay_start_failed", err);
  process.exit(1);
}

let shuttingDown = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info("relay_stopping", { reason: signal });
    void server.close().then(
      () => process.exit(0),
      (err: unknown) => {
        logCaught("relay_stop_failed", err);
        process.exit(1);
      },
    );
  });
}

// Last-resort handlers. `logCaught` keeps the error message itself out of the
// log, since an exception raised while handling a scan can carry its value.
process.on("uncaughtException", (err) => logCaught("uncaught_exception", err));
process.on("unhandledRejection", (err) => logCaught("unhandled_rejection", err));
