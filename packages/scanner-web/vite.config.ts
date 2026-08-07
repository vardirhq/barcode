import { defineConfig } from "vite";

export default defineConfig({
  // Served at /p/ by the relay, so the two apps' asset trees cannot collide.
  base: "/p/",
  build: {
    target: "es2022",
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
