import { defineConfig, devices } from '@playwright/test';

/**
 * The browser tests run against the built page served by the real server, on
 * its own port and with its own data directory, so they never touch the
 * sources kept by a running Needledrop.
 *
 * Browser: the installed Google Chrome by default (no browser download).
 * NEEDLEDROP_BROWSER=chromium|firefox|webkit uses a Playwright build instead.
 */
const pick = process.env['NEEDLEDROP_BROWSER'] ?? 'chrome';
const browser =
  pick === 'firefox' ? devices['Desktop Firefox'] : pick === 'webkit' ? devices['Desktop Safari'] : pick === 'chromium' ? devices['Desktop Chrome'] : { ...devices['Desktop Chrome'], channel: 'chrome' };

export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 60_000,
  forbidOnly: !!process.env['CI'],
  retries: 0,
  // One at a time: the tests share one server, and that server keeps one mix.
  workers: 1,
  reporter: 'list',
  // Reduced motion: the page then jumps to the editor instead of scrolling smoothly,
  // so a test never measures the waveform while it is still moving.
  use: { baseURL: 'http://127.0.0.1:4318', trace: 'retain-on-failure', contextOptions: { reducedMotion: 'reduce' } },
  projects: [{ name: pick, use: browser }],
  webServer: [
    {
      // The data directory is emptied first: a run starts from nothing, as it does in CI, whatever an earlier failed run left behind.
      command: 'rm -rf .data/e2e && npm run build && node server/main.ts --port 4318',
      url: 'http://127.0.0.1:4318/api/health',
      // The hosted copy of the page is served from port 4319 below, standing in for GitHub Pages.
      // Demucs is stood in for by a script that writes exact fractions of its input.
      env: { NEEDLEDROP_DATA: '.data/e2e', NEEDLEDROP_PAGE_ORIGIN: 'http://127.0.0.1:4319', NEEDLEDROP_DEMUCS: 'tests/tools/fake-demucs.mjs' },
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      // The GitHub Pages build, pointed at the test server, under the same /needledrop/ path.
      command: 'npx vite build --outDir .data/pages-e2e --emptyOutDir && node scripts/serve-static.mjs .data/pages-e2e 4319 /needledrop/',
      url: 'http://127.0.0.1:4319/needledrop/',
      env: { VITE_API_BASE: 'http://127.0.0.1:4318', NEEDLEDROP_BASE: '/needledrop/' },
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
