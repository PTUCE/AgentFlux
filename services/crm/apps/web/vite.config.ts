import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  base: "/crm/",
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { "/crm/api": { target: "http://127.0.0.1:3000", rewrite: (path) => path.slice(4) } },
  },
  build: {
    sourcemap: false,
    // Keine Inline-Skripte, damit die strenge Content Security Policy greift.
    assetsInlineLimit: 0,
  },
});
