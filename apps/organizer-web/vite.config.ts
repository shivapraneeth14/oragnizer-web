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
      VITE_APP_DEEPLINK_BASE: "chigzo://",
      VITE_APP_URL: "http://localhost:3000",
      VITE_GOOGLE_MAPS_API_KEY: "AIza-test-key",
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
        name: "chigzo Organizer",
        short_name: "chigzo Organizer",
        description: "chigzo organizer dashboard for creating and managing events.",
        theme_color: "#183D35",
        background_color: "#F7F5EF",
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
        // Never pre-download feature chunks the visitor has not used. The
        // city dataset alone is several megabytes.
        globIgnores: [
          "**/event-form-*.js",
          "**/check-in-page-*.js",
          "**/scan-modal-*.js",
          "**/location-fields-*.js",
          "**/city-select-*.js",
          "**/new-user-flow-*.js",
          // Country flags are static assets fetched on demand; precaching all
          // ~265 of them would add megabytes to every service worker install.
          "**/flags/*.svg",
        ],
        navigateFallback: "/index.html",
        cleanupOutdatedCaches: true,
        maximumFileSizeToCacheInBytes: 3 * 1024 * 1024,
        runtimeCaching: [
          {
            // Lazy chunks are cached the first time they are actually used.
            urlPattern: /\/assets\/.*\.(?:js|css)$/,
            handler: "CacheFirst",
            options: {
              cacheName: "app-chunks",
              expiration: { maxEntries: 60, maxAgeSeconds: 2592000 },
            },
          },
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
  server: { host: "0.0.0.0" },
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          "vendor-react": ["react", "react-dom", "react-router-dom"],
          "vendor-supabase": ["@supabase/supabase-js"],
        },
      },
    },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "ui/src/globals.css": path.resolve(__dirname, "../../packages/ui/src/globals.css"),
    },
  },
})
