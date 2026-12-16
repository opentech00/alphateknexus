import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

function redirectReturnPost(req: { method?: string; url?: string }, res: { statusCode: number; setHeader: (name: string, value: string) => void; end: () => void }) {
  const url = req.url || '';
  const path = (url.split('?')[0] || '').replace(/\/+$/, '') || '/';
  if (req.method && req.method !== 'GET' && req.method !== 'HEAD' && (path === '/payment-return' || path === '/field-paid')) {
    res.statusCode = 303;
    res.setHeader('Location', url);
    res.end();
    return true;
  }
  return false;
}

function clientReturnFallback(): Plugin {
  const rewrite = (url?: string) => {
    if (!url) return url;
    const qIndex = url.indexOf('?');
    const path = qIndex === -1 ? url : url.slice(0, qIndex);
    const query = qIndex === -1 ? '' : url.slice(qIndex);
    const page = new URLSearchParams(query.startsWith('?') ? query.slice(1) : query).get('page');
    const isReturn =
      path === '/payment-return' || path === '/payment-return/' ||
      path === '/field-paid' || path === '/field-paid/' ||
      page === 'payment-return' || page === 'field-paid';
    return isReturn ? `/index.html${query}` : url;
  };
  return {
    name: 'client-return-fallback',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (redirectReturnPost(req, res)) return;
        req.url = rewrite(req.url);
        next();
      });
    },
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        if (redirectReturnPost(req, res)) return;
        req.url = rewrite(req.url);
        next();
      });
    },
  };
}

export default defineConfig({
  plugins: [
    clientReturnFallback(),
    react(),
    VitePWA({
      registerType: 'prompt',
      injectRegister: false,
      includeAssets: [
        'icons/pwa-192.png',
        'icons/pwa-512.png',
        'icons/pwa-512-maskable.png',
        'icons/apple-touch-icon.png',
        'icons/apple-touch-icon-*.png',
        'icons/apple-splash-*.png',
        'offline.html',
      ],
      manifest: {
        id: '/',
        name: 'AlphaTek Nexus',
        short_name: 'AlphaTek',
        description: 'Book and manage essential services from your iPhone home screen.',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        display_override: ['standalone', 'minimal-ui'],
        orientation: 'portrait',
        background_color: '#0f172a',
        theme_color: '#0f172a',
        lang: 'en',
        dir: 'ltr',
        categories: ['business', 'lifestyle'],
        prefer_related_applications: false,
        handle_links: 'preferred',
        launch_handler: { client_mode: ['navigate-existing', 'auto'] },
        icons: [
          { src: 'icons/pwa-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: 'icons/pwa-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: 'icons/pwa-512-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
          { src: 'icons/apple-touch-icon.png', sizes: '180x180', type: 'image/png', purpose: 'any' },
        ],
        shortcuts: [
          { name: 'Home', short_name: 'Home', url: '/', icons: [{ src: 'icons/pwa-192.png', sizes: '192x192' }] },
          { name: 'Book a service', short_name: 'Book', url: '/?page=services', icons: [{ src: 'icons/pwa-192.png', sizes: '192x192' }] },
          { name: 'My bookings', short_name: 'Bookings', url: '/?page=bookings', icons: [{ src: 'icons/pwa-192.png', sizes: '192x192' }] },
          { name: 'Wallet', short_name: 'Wallet', url: '/?page=account', icons: [{ src: 'icons/pwa-192.png', sizes: '192x192' }] },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,ico,png,svg,webp,woff2,woff}'],
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [
          /^\/admin(?:\.html|\/)/,
          /^\/employee(?:\.html|\/)/,
          /^\/field(?:\.html|\/)/,
        ],
        runtimeCaching: [
          {
            urlPattern: /^https:\/\/fonts\.(googleapis|gstatic)\.com\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'google-fonts',
              expiration: { maxEntries: 20, maxAgeSeconds: 60 * 60 * 24 * 365 },
            },
          },
          {
            urlPattern: /\/icons\/apple-splash-.*\.png$/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'apple-splash',
              expiration: { maxEntries: 20, maxAgeSeconds: 60 * 60 * 24 * 365 },
            },
          },
          {
            urlPattern: /\.(?:png|jpg|jpeg|svg|webp|gif)$/i,
            handler: 'StaleWhileRevalidate',
            options: {
              cacheName: 'images',
              expiration: { maxEntries: 80, maxAgeSeconds: 60 * 60 * 24 * 30 },
            },
          },
        ],
      },
      devOptions: { enabled: false },
    }),
  ],
  appType: 'mpa',
  envPrefix: ['VITE_', 'MAPBOX_'],
  build: {
    target: ['es2020', 'safari14'],
    cssTarget: 'safari14',
    rollupOptions: {
      input: {
        main: 'index.html',
        admin: 'admin.html',
        employee: 'employee.html',
        field: 'field.html',
      },
      output: {
        manualChunks: {
          'react-vendor': ['react', 'react-dom'],
          'supabase': ['@supabase/supabase-js'],
          'icons': ['lucide-react'],
          'mapbox': ['mapbox-gl'],
        },
      },
    },
    chunkSizeWarningLimit: 600,
    assetsInlineLimit: 4096,
  },
  optimizeDeps: {
    include: ['mapbox-gl'],
  },
});
