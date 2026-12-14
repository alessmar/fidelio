import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      // lwan has no MIME type for .webmanifest; .json is served as application/json.
      manifestFilename: 'manifest.json',
      manifest: {
        name: 'Fidelio',
        short_name: 'Fidelio',
        description: 'Your loyalty cards, ready to scan at the till.',
        theme_color: '#171717',
        background_color: '#ffffff',
        display: 'standalone',
        start_url: '/',
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
        ],
      },
      workbox: {
        // The app bundle (barcode renderer) and the scanner's wasm are over workbox's 2 MiB default.
        maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
        globPatterns: ['**/*.{js,css,html,png,svg,woff2,wasm}'],
        navigateFallbackDenylist: [/^\/api\//],
        // Cards stay available offline at the till: network first, last good list as fallback.
        // A 5xx (proxy up, server down) is turned into a failure so the fallback is used too.
        runtimeCaching: [
          {
            urlPattern: ({ url, request }) => url.pathname === '/api/cards' && request.method === 'GET',
            handler: 'NetworkFirst',
            options: {
              cacheName: 'cards',
              networkTimeoutSeconds: 3,
              plugins: [
                {
                  fetchDidSucceed: async ({ response }) => {
                    if (response.status >= 500) throw new Error(`Server answered ${response.status}`)
                    return response
                  },
                },
              ],
            },
          },
        ],
      },
    }),
  ],
  // In dev, the C server (make run in ../server) answers /api.
  server: { proxy: { '/api': 'http://localhost:8080' } },
})
