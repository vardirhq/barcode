import { defineConfig } from "vite";

export default defineConfig({
  // One app, one asset tree, served at both `/` and `/p/`. The base must stay
  // `/` so the absolute asset URLs in index.html resolve identically no matter
  // which of the two paths served the document.
  base: "/",
  build: {
    target: "es2022",
    // No sourcemaps in production: they would let anything that can read the
    // bundle reconstruct the source, and there is no error reporting to feed.
    sourcemap: false,
    // The WASM decoder is a large asset; inlining it would bloat the entry.
    assetsInlineLimit: 4096,
  },
  server: {
    proxy: {
      "/api": "http://localhost:3000",
      "/ws": { target: "ws://localhost:3000", ws: true },
    },
  },
});
