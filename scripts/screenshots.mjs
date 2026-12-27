// Screenshots of a running Needledrop with a source open, for the README and for checking the look.
// Usage: node scripts/screenshots.mjs <base-url> <source-id> <out-dir>
import { chromium } from '@playwright/test';
import path from 'node:path';

const [base, id, out] = process.argv.slice(2);
if (!base || !id || !out) throw new Error('usage: node scripts/screenshots.mjs <base-url> <source-id> <out-dir>');
const browser = await chromium.launch({ channel: 'chrome' });
for (const scheme of ['light', 'dark']) {
  const page = await browser.newPage({ viewport: { width: 1180, height: 1000 }, colorScheme: scheme, deviceScaleFactor: 2 });
  await page.goto(base);
  await page.locator('.recent li', { has: page.locator(`text=Open`) }).first().waitFor();
  await page.evaluate(async (sid) => {
    const list = await (await fetch('/api/sources')).json();
    const i = list.filter((s) => s.state === 'ready').findIndex((s) => s.id === sid);
    document.querySelectorAll('.recent li')[i].querySelector('button').click();
  }, id);
  const set = async (label, value) => {
    await page.getByLabel(label, { exact: true }).fill(value);
    await page.getByLabel(label, { exact: true }).press('Enter');
  };
  await set('Start time', '3:10');
  await set('End time', '3:30');
  await page.getByRole('button', { name: 'Fit selection' }).click();
  await page.getByRole('button', { name: 'Zoom out' }).click();
  await page.getByRole('button', { name: 'Export sample' }).click();
  await page.locator('.result .verdict').waitFor();
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(out, `editor-${scheme}.png`), fullPage: true });
  if (scheme === 'light') {
    await page.getByRole('button', { name: 'Zoom here' }).first().click();
    for (let i = 0; i < 5; i++) await page.getByRole('button', { name: 'Zoom in' }).click();
    await page.waitForTimeout(500);
    await page.locator('canvas.detail').screenshot({ path: path.join(out, 'samples.png') });
    await page.setViewportSize({ width: 390, height: 900 });
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(out, 'phone.png'), fullPage: true });
  }
  await page.close();
}
await browser.close();
