/**
 * Stage the WASM text-recognition engine into `public/ocr/`.
 *
 * The engine's own defaults fetch its core and language model from a CDN. That
 * is not an option here: the relay serves `default-src 'self'`, and a
 * third-party request from a live scanner page would tell someone else that a
 * session is in progress. Same rule as the fonts — see src/fonts/README.md.
 *
 * `public/` rather than an import: the engine loads its core and traineddata by
 * URL at runtime, from inside a worker, so the paths have to be stable strings
 * that survive a production build. Vite copies this directory verbatim.
 *
 * The output is generated and git-ignored. It is rebuilt from node_modules by
 * `npm run build` and `npm run dev`, so nothing multi-megabyte lives in the
 * repository.
 */

import { createRequire } from "node:module";
import { copyFile, mkdir, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const outDir = resolve(here, "../public/ocr");

/** Resolves a dependency's root through node_modules, hoisted or nested. */
function packageRoot(name) {
  return dirname(require.resolve(`${name}/package.json`));
}

const core = packageRoot("tesseract.js-core");

const assets = [
  // The thread the engine actually runs on. Loaded from this path directly
  // rather than re-served from a blob: URL, which the CSP would refuse.
  join(packageRoot("tesseract.js"), "dist/worker.min.js"),

  // Single-file core builds, one per WASM feature level; the worker picks the
  // best one the device supports at runtime and fetches only that one. The
  // `-lstm` variants drop the legacy engine, which the LSTM-only traineddata
  // below does not need and which would roughly double the download.
  join(core, "tesseract-core-lstm.wasm.js"),
  join(core, "tesseract-core-simd-lstm.wasm.js"),
  join(core, "tesseract-core-relaxedsimd-lstm.wasm.js"),

  // English, integer-quantised. The full-precision model is ~11 MB for accuracy
  // a phone camera pointed at a label will never expose; this is ~3 MB.
  join(packageRoot("@tesseract.js-data/eng"), "4.0.0_best_int/eng.traineddata.gz"),
];

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

let total = 0;
for (const source of assets) {
  const name = source.split("/").pop();
  await copyFile(source, join(outDir, name));
  total += (await stat(source)).size;
}

const mb = (total / 1024 / 1024).toFixed(1);
console.log(`ocr assets: ${assets.length} files, ${mb} MB staged in public/ocr`);
