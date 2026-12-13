import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const apiTarget =
  process.env.VITE_API_TARGET ||
  process.env.VITE_BACKEND_URL ||
  'http://127.0.0.1:8765';

const wsTarget =
  process.env.VITE_BACKEND_WS_URL || apiTarget.replace(/^http/, 'ws');

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
      '@rubato/schema': path.resolve(repoRoot, 'shared/schema/ts/index.ts'),
    },
  },
  server: {
    port: Number(process.env.RUBATO_UI_PORT) || 5173,
    strictPort: false,
    fs: {
      allow: [repoRoot],
    },
    proxy: {
      '/api': {
        target: apiTarget,
        changeOrigin: true,
        ws: true,
      },
      '/ws': {
        target: wsTarget,
        ws: true,
        changeOrigin: true,
      },
    },
  },
  worker: {
    format: 'es',
  },
  optimizeDeps: {
    exclude: ['verovio'],
  },
  test: {
    environment: 'node',
    globals: true,
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    testTimeout: 30000,
  },
});
