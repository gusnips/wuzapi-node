import { defineConfig } from "vite";
import { readdirSync } from "fs";
import { basename, resolve } from "path";

// Derived from the directory rather than hand-listed: the manual list silently
// drifted and omitted status, call and system, so those had no deep-import path.
const moduleEntries = Object.fromEntries(
  readdirSync(resolve(__dirname, "src/modules"))
    .filter((file) => file.endsWith(".ts"))
    .map((file) => [
      `modules/${basename(file, ".ts")}`,
      resolve(__dirname, "src/modules", file),
    ])
);

export default defineConfig({
  build: {
    lib: {
      entry: {
        index: resolve(__dirname, "src/index.ts"),
        client: resolve(__dirname, "src/client.ts"),
        "wuzapi-client": resolve(__dirname, "src/wuzapi-client.ts"),
        ...moduleEntries,
        "types/index": resolve(__dirname, "src/types/index.ts"),
        "guard/index": resolve(__dirname, "src/guard/index.ts"),
        cli: resolve(__dirname, "src/cli.ts"),
      },
      formats: ["cjs"],
    },
    rollupOptions: {
      external: ["axios", /^node:/],
      output: {
        entryFileNames: "[name].js",
        chunkFileNames: "[name].js",
        assetFileNames: "[name].[ext]",
        exports: "named",
      },
    },
    sourcemap: true,
    minify: false,
  },
});
