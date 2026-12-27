import { defineConfig, type Plugin } from 'vite';

/**
 * `vite build` writes the page to dist/, which the local server serves.
 * `vite dev` is for working on the page: it proxies /api to a server started
 * with --api-only (see scripts/dev.mjs).
 *
 * `npm run build:pages` builds the copy for GitHub Pages into dist-pages/: the
 * same page under /needledrop/, calling the server on the visitor's own machine
 * (VITE_API_BASE). The local server sends the Content-Security-Policy as a
 * header; GitHub Pages cannot, so that build carries it in a meta tag.
 */
const apiBase = process.env['VITE_API_BASE'] ?? '';

function hostedCsp(): Plugin {
  return {
    name: 'needledrop-hosted-csp',
    apply: 'build',
    transformIndexHtml(html) {
      if (!apiBase) return html;
      const csp = [
        "default-src 'none'",
        "script-src 'self'",
        "style-src 'self'",
        "img-src 'self'",
        `media-src ${apiBase} blob:`,
        `connect-src ${apiBase}`,
        "base-uri 'none'",
        "form-action 'none'",
      ].join('; ');
      return html.replace('<meta name="viewport"', `<meta http-equiv="Content-Security-Policy" content="${csp}" />\n    <meta name="viewport"`);
    },
  };
}

export default defineConfig({
  base: process.env['NEEDLEDROP_BASE'] ?? '/',
  plugins: [hostedCsp()],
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
