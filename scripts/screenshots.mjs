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
  // The mix shown is built here: start from an empty one, and leave an empty one behind.
  const emptyMix = () => page.evaluate(() => fetch('/api/mix', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ clips: [] }) }));
  await emptyMix();
  await page.reload();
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
  await page.locator('.editor').screenshot({ path: path.join(out, `editor-${scheme}.png`) });

  await page.getByRole('button', { name: 'Add selection to mix' }).click();
  for (const [start, end] of [['1:00', '1:12'], ['5:02', '5:16']]) {
    await set('End time', '9:00');
    await set('Start time', start);
    await set('End time', end);
    await page.getByRole('button', { name: 'Add selection to mix' }).click();
  }
  await page.getByLabel('Clip 2 starts at').waitFor();
  await page.getByRole('button', { name: 'Crossfade clip 2 with the clip before it' }).click();
  await page.getByRole('button', { name: 'Crossfade clip 3 with the clip before it' }).click();
  await page.getByLabel('Clip 2 gain in dB').fill('-3');
  await page.getByLabel('Clip 2 gain in dB').press('Tab');
  await page.getByRole('button', { name: 'Export mix' }).click();
  await page.locator('.mix .result .verdict').waitFor();
  await page.waitForTimeout(600);
  await page.locator('.panel.mix').screenshot({ path: path.join(out, `mix-${scheme}.png`) });
  if (scheme === 'light') {
    await page.getByRole('button', { name: 'Zoom here' }).first().click();
    for (let i = 0; i < 5; i++) await page.getByRole('button', { name: 'Zoom in' }).click();
    await page.waitForTimeout(500);
    await page.locator('canvas.detail').screenshot({ path: path.join(out, 'samples.png') });
    await page.setViewportSize({ width: 390, height: 900 });
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(out, 'phone.png'), fullPage: true });
  }
  await emptyMix();
  await page.close();
}
await browser.close();
