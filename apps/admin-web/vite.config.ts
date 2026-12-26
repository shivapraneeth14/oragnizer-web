import { defineConfig } from "vitest/config"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"
import { VitePWA } from "vite-plugin-pwa"
import path from "path"

// A hosted production build must say which environment it is for. Failing here
// keeps the version that is already live.
if (process.env.VERCEL_ENV === "production" && process.env.VITE_APP_ENV !== "production") {
  throw new Error("Set VITE_APP_ENV=production (and both project refs) for the production build.")
}

export default defineConfig({
  server: {
    host: "0.0.0.0",
    port: 5174,
  },
  test: {
    globals: true,
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    env: {
      VITE_APP_ENV: "test",
      VITE_SUPABASE_URL: "http://127.0.0.1:54321",
      VITE_SUPABASE_ANON_KEY: "mock-anon-key",
      VITE_SUPABASE_PROJECT_REF_DEV: "local",
      VITE_SUPABASE_PROJECT_REF_PROD: "prodref",
      VITE_PUBLIC_SITE_URL: "http://localhost:3000",
    },
  },
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: "autoUpdate",
      injectRegister: "auto",
      includeAssets: ["favicon.png", "apple-touch-icon.png", "icon.svg", "icons/*.png"],
      manifest: {
        name: "chigzo Admin",
        short_name: "chigzo Admin",
        description: "chigzo admin console for managing communities and events.",
        theme_color: "#C2185B",
        background_color: "#ffffff",
        display: "standalone",
        start_url: "/",
        scope: "/",
        icons: [
          { src: "icons/Icon-192.png", sizes: "192x192", type: "image/png" },
          { src: "icons/Icon-512.png", sizes: "512x512", type: "image/png" },
          {
            src: "icons/Icon-maskable-192.png",
            sizes: "192x192",
            type: "image/png",
            purpose: "maskable",
          },
          {
            src: "icons/Icon-maskable-512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ],
      },
      workbox: {
        globPatterns: ["**/*.{js,css,html,png,svg,ico,woff2}"],
        navigateFallback: "/index.html",
        cleanupOutdatedCaches: true,
        runtimeCaching: [
          {
            urlPattern: /\.(?:png|jpg|jpeg|svg|gif|webp)$/,
            handler: "CacheFirst",
            options: {
              cacheName: "images",
              expiration: { maxEntries: 100, maxAgeSeconds: 2592000 },
            },
          },
        ],
      },
    }),
  ],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "ui/src/globals.css": path.resolve(__dirname, "../../packages/ui/src/globals.css"),
    },
  },
})
