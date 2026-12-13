import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from '@playwright/test';

const frontendDir = path.resolve(__dirname, '../../frontend');
const systemChromium = '/usr/bin/chromium';

export default defineConfig({
  testDir: __dirname,
  timeout: 60_000,
  expect: {
    timeout: 15_000,
  },
  fullyParallel: false,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:4173',
    viewport: { width: 1440, height: 900 },
    acceptDownloads: true,
    launchOptions: {
      ...(fs.existsSync(systemChromium) ? { executablePath: systemChromium } : {}),
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-crash-reporter'],
      env: {
        ...process.env,
        XDG_CONFIG_HOME: '/tmp/rubato-chromium-config',
        XDG_CACHE_HOME: '/tmp/rubato-chromium-cache',
      },
    },
  },
  webServer: {
    command: './node_modules/.bin/vite --host 127.0.0.1 --port 4173 --strictPort',
    cwd: frontendDir,
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
});
