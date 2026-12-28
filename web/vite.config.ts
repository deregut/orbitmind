import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { VitePWA } from "vite-plugin-pwa";

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: "autoUpdate",
      includeAssets: ["favicon.ico", "apple-touch-icon.png", "icon.svg", "logo.svg"],
      workbox: {
        navigateFallbackDenylist: [/^\/api\//],
        // Diagram engines and document parsers are large and rarely used;
        // fetch them on demand instead of precaching them on first visit.
        // (The lowercase diagram-*, *-definition-*, swimlanes, layout,
        // cose-bilkent, d3, dagre and shared chunk-* files are mermaid
        // internals the old patterns missed; pdf/mammoth load only when a
        // document is opened or attached.)
        globIgnores: [
          "**/*Diagram*.js",
          "**/diagram-*.js",
          "**/*-definition-*.js",
          "**/cytoscape*.js",
          "**/cynefin*.js",
          "**/mermaid*.js",
          "**/swimlanes*.js",
          "**/layout-*.js",
          "**/cose-bilkent-*.js",
          "**/d3-*.js",
          "**/dagre-*.js",
          "**/chunk-*.js",
          "**/pdf-*.js",
          "**/pdf.worker*.js",
          "**/mammoth-*.js",
        ],
      },
      manifest: {
        name: "OrbitMind",
        short_name: "OrbitMind",
        description: "Self-hosted AI agent workspace",
        theme_color: "#0b0f1a",
        background_color: "#0b0f1a",
        display: "standalone",
        start_url: "/",
        icons: [
          { src: "/pwa-192.png", sizes: "192x192", type: "image/png" },
          { src: "/pwa-512.png", sizes: "512x512", type: "image/png" },
          { src: "/maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
          { src: "/icon.svg", sizes: "any", type: "image/svg+xml" },
        ],
      },
    }),
  ],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: process.env.API_PROXY_TARGET ?? "http://localhost:3000",
        changeOrigin: true,
      },
    },
  },
  build: {
    target: "es2022",
    chunkSizeWarningLimit: 1000,
    rollupOptions: {
      output: {
        // Name the mammoth chunk so the service worker can leave it out
        // of the precache (it otherwise lands in an index-*.js chunk,
        // indistinguishable from the main bundle). Naming only — unlike
        // manualChunks this does not make it eager; it stays behind its
        // dynamic import.
        chunkFileNames: (chunk) =>
          chunk.moduleIds.some((id) => id.includes("mammoth"))
            ? "assets/mammoth-[hash].js"
            : "assets/[name]-[hash].js",
      },
    },
  },
});
