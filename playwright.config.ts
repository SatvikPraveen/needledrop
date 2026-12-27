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
  reporter: 'list',
  // Reduced motion: the page then jumps to the editor instead of scrolling smoothly,
  // so a test never measures the waveform while it is still moving.
  use: { baseURL: 'http://127.0.0.1:4318', trace: 'retain-on-failure', contextOptions: { reducedMotion: 'reduce' } },
  projects: [{ name: pick, use: browser }],
  webServer: {
    command: 'npm run build && node server/main.ts --port 4318',
    url: 'http://127.0.0.1:4318/api/health',
    env: { NEEDLEDROP_DATA: '.data/e2e' },
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
