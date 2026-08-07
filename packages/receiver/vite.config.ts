import { defineConfig } from "vite";

export default defineConfig({
  base: "/",
  build: {
    target: "es2022",
    // No sourcemaps in production: they would let anything that can read the
    // bundle reconstruct the source, and there is no error reporting to feed.
    sourcemap: false,
  },
  server: {
    proxy: {
      "/api": "http://localhost:3000",
      "/ws": { target: "ws://localhost:3000", ws: true },
    },
  },
});
