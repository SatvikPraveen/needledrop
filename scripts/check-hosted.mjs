// Opens the published page in the installed Chrome and checks that it reaches the
// Needledrop server running on this machine. Run it while `npm start` is running.
// Usage: node scripts/check-hosted.mjs [page-url]
import { chromium } from '@playwright/test';

const url = process.argv[2] ?? 'https://satvikpraveen.github.io/needledrop/';
const browser = await chromium.launch({ channel: 'chrome' });
const context = await browser.newContext();
// Chrome asks the user before a public page may reach a loopback address; grant it as the user would.
await context.grantPermissions(['local-network-access'], { origin: new URL(url).origin }).catch((e) => console.log(`(permission not granted up front: ${e.message.split('\n')[0]})`));
const page = await context.newPage();
const problems = [];
page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
page.on('pageerror', (e) => problems.push(e.message));
await page.goto(url);
const footer = page.locator('footer');
try {
  await footer.filter({ hasText: 'the work is done by the server at' }).waitFor({ timeout: 15_000 });
  console.log('CONNECTED:', await footer.textContent());
  const recent = await page.locator('.recent li .name').allTextContents();
  console.log('loaded sources listed:', recent);
} catch {
  console.log('NOT CONNECTED. Status:', await page.locator('.status').first().textContent());
}
console.log('console errors:', problems);
await browser.close();
