import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { loadConfig } from "../dist/config.js";
import { buildServer } from "../dist/server.js";

/**
 * Both devices open the same app, so `/` and `/p/` must return the same document.
 * A fixture stands in for a real Vite build: this suite is about routing, and
 * tying it to `npm run build` having happened first would make it skip silently.
 */

const INDEX = "<!doctype html><title>Scanner</title><script src=/assets/app.js></script>";
const ASSET = "console.log('app')";

let close: (() => Promise<void>) | null = null;
let origin = "";
let dist = "";

before(async () => {
  dist = mkdtempSync(join(tmpdir(), "barcode-static-"));
  writeFileSync(join(dist, "index.html"), INDEX);
  mkdirSync(join(dist, "assets"));
  writeFileSync(join(dist, "assets", "app.js"), ASSET);

  const config = loadConfig({
    PORT: "0",
    PUBLIC_ORIGIN: "http://127.0.0.1",
    STATIC_ROOT: dist,
  });
  const server = await buildServer(config);
  await server.app.listen({ port: 0, host: "127.0.0.1" });

  const address = server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("no address");
  origin = `http://127.0.0.1:${address.port}`;
  close = server.close;
});

after(async () => {
  await close?.();
  if (dist) rmSync(dist, { recursive: true, force: true });
});

describe("serving one app at both paths", () => {
  it("serves the app at /", async () => {
    const response = await fetch(`${origin}/`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), INDEX);
  });

  it("serves the same document at /p and /p/", async () => {
    // The pairing QR encodes /p. Both spellings must render the app rather than
    // redirect: nothing should depend on a browser re-applying the fragment
    // across a 3xx, because the fragment is the credential.
    for (const path of ["/p", "/p/"]) {
      const response = await fetch(`${origin}${path}`, { redirect: "error" });
      assert.equal(response.status, 200, `${path} should not redirect`);
      assert.equal(await response.text(), INDEX, `${path} should return the app`);
    }
  });

  it("serves assets from one tree, so /p/ can reference them absolutely", async () => {
    const response = await fetch(`${origin}/assets/app.js`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), ASSET);
  });

  it("keeps the API and health routes ahead of the static handler", async () => {
    const health = await fetch(`${origin}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, sessions: 0 });

    const robots = await fetch(`${origin}/robots.txt`);
    assert.equal(robots.status, 200);
    assert.match(await robots.text(), /Disallow: \//);
  });

  it("still applies the security headers to a static document", async () => {
    // Anything loaded into either page can read scanned values, so the CSP has to
    // survive the move to a single asset tree.
    const response = await fetch(`${origin}/p/`);
    assert.match(response.headers.get("content-security-policy") ?? "", /default-src 'self'/);
    assert.equal(response.headers.get("x-frame-options"), "DENY");
    assert.match(response.headers.get("x-robots-tag") ?? "", /noindex/);
  });
});
