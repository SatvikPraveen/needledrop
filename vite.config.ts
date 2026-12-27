import { defineConfig } from 'vite';

/**
 * `vite build` writes the page to dist/, which the local server serves.
 * `vite dev` is for working on the page: it proxies /api to a server started
 * with --api-only (see scripts/dev.mjs).
 */
export default defineConfig({
  build: {
    target: 'es2023',
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    sourcemap: false,
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': { target: 'http://127.0.0.1:4317', changeOrigin: true },
    },
  },
});
