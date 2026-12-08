import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const proxyTarget = (process.env.STUDIO_API_PROXY_TARGET ?? "").trim() || "http://127.0.0.1:23262";
const proxyChangeOrigin = !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(proxyTarget);

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
    },
  },
  server: {
    host: "127.0.0.1",
    port: 23261,
    strictPort: true,
    proxy: {
      "/api": {
        target: proxyTarget,
        changeOrigin: proxyChangeOrigin,
      },
      "/tasks": {
        target: proxyTarget,
        changeOrigin: proxyChangeOrigin,
      },
      "/ping": {
        target: proxyTarget,
        changeOrigin: proxyChangeOrigin,
      },
      "/mcp": {
        target: proxyTarget,
        changeOrigin: proxyChangeOrigin,
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks: {
          "vendor-react": ["react", "react-dom"],
          "vendor-query": ["@tanstack/react-query"],
          "vendor-icons": ["lucide-react"],
        },
      },
    },
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: "./src/testSetup.ts",
  },
});
