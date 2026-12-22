import { resolve } from "path";
import { defineConfig } from "vite";

/** The guard's panel: static files that ship in the package and are served at /guard/. */
export default defineConfig({
  root: resolve(__dirname, "panel"),
  base: "./",
  build: { outDir: resolve(__dirname, "dist/panel"), emptyOutDir: true },
  // `bun run panel` shows the panel with a guard running on its default port.
  server: { proxy: { "^/(guard|session|admin|chat)/": "http://127.0.0.1:8090" } },
});
