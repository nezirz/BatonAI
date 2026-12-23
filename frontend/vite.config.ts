import { defineConfig } from "vite";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root,
  clearScreen: false,
  server: { port: 5173, strictPort: true },
  build: { outDir: resolve(root, "../frontend-dist"), emptyOutDir: true },
  envPrefix: ["VITE_", "TAURI_ENV_"]
});
