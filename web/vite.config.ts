import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Two pages: the listener page (/) and the host panel (/host).
// `npm run dev` proxies the API and stream to a running audio_party.py.
const host = "http://127.0.0.1:8765";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      input: {
        index: resolve(import.meta.dirname, "index.html"),
        host: resolve(import.meta.dirname, "host.html"),
      },
    },
  },
  server: {
    host: true,
    proxy: { "/api": host, "/stream": host },
  },
});
