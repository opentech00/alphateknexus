import { defineConfig, devices } from '@playwright/test';

const origin = 'http://127.0.0.1:4179';

export default defineConfig({
  testDir: './tests/web',
  timeout: 45_000,
  use: {
    baseURL: origin,
    serviceWorkers: 'block',
    trace: 'retain-on-failure',
    launchOptions: { args: ['--host-resolver-rules=MAP alphateknexus.vercel.app ~NOTFOUND'] },
  },
  projects: [
    { name: 'desktop-web', use: { ...devices['Desktop Chrome'] } },
    { name: 'mobile-web', use: { ...devices['Pixel 7'] } },
  ],
  webServer: {
    command: 'npx vite build --outDir node_modules/.cache/monime-web-dist && npm run preview -- --outDir node_modules/.cache/monime-web-dist --host 127.0.0.1 --port 4179 --strictPort',
    url: origin,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      VITE_SUPABASE_URL: 'https://payment-test.supabase.invalid',
      VITE_SUPABASE_ANON_KEY: 'test-public-key',
      VITE_SUPABASE_PUBLISHABLE_KEY: 'test-public-key',
      VITE_MAPBOX_ACCESS_TOKEN: '',
    },
  },
});
