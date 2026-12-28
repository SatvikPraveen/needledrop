/**
 * The copy of the page built for GitHub Pages: served from another origin, under
 * /needledrop/, and talking to the Needledrop server across origins.
 */
import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { signal, signalWav, wavData } from '../integration/helpers.ts';

const PAGE = 'http://127.0.0.1:4319/needledrop/';
const SERVER = 'http://127.0.0.1:4318';
const RATE = 44100;

test('waits for the server, then loads, plays, exports and downloads across origins', async ({ page, request }) => {
  // The server keeps one mix: start from an empty one.
  expect((await request.put(`${SERVER}/api/mix`, { headers: { origin: SERVER }, data: { clips: [] } })).status()).toBe(200);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));

  // The server "is not running": every request to it fails.
  await page.route(`${SERVER}/**`, (route) => route.abort('connectionrefused'));
  await page.goto(PAGE);
  await expect(page.locator('.status.waiting')).toContainText('Waiting for the Needledrop server on this computer.');
  await expect(page.locator('.status.waiting')).toContainText(SERVER);
  await expect(page.getByRole('button', { name: 'Load', exact: true })).toBeDisabled();

  // It starts: the page connects by itself.
  await page.unroute(`${SERVER}/**`);
  await expect(page.locator('.status.waiting')).toHaveCount(0, { timeout: 10_000 });
  await expect(page.locator('footer')).toContainText(`the work is done by the server at ${SERVER}`);
  await expect(page.getByRole('button', { name: 'Load', exact: true })).toBeEnabled();

  await page.getByLabel('Audio or video file').setInputFiles({ name: 'Hosted Signal.wav', mimeType: 'audio/wav', buffer: signalWav(RATE * 4, RATE, 2, 16) });
  await expect(page.getByRole('heading', { name: 'Hosted Signal' })).toBeVisible();
  for (const [label, value] of [['Start time', '0:01.000'], ['End time', '0:01.500']] as const) {
    await page.getByLabel(label).fill(value);
    await page.getByLabel(label).press('Enter');
  }
  await expect(page.locator('.exact')).toContainText('Frames 44,100 to 66,150');

  // Both playback paths work from another origin.
  await page.getByRole('button', { name: 'Play selection' }).click();
  await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible();
  await page.getByRole('button', { name: 'Stop' }).click();
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible();
  await expect(page.locator('.editor .transport .readout')).not.toHaveText('Playhead 0:00.000');
  await page.getByRole('button', { name: 'Stop' }).click();

  await page.getByLabel('Format', { exact: true }).selectOption('wav');
  await page.getByRole('button', { name: 'Export sample' }).click();
  const card = page.locator('.editor .result').first();
  await expect(card.locator('.verdict')).toHaveText('Checked by decoding the file again: all 22,050 frames are identical to the cut.');

  const [download] = await Promise.all([page.waitForEvent('download'), card.getByRole('link', { name: 'Download' }).click()]);
  expect(download.suggestedFilename()).toBe('Hosted Signal 0m01.000s-0m01.500s.wav');
  const { data } = wavData(await readFile(await download.path()));
  expect(data.length).toBe(22_050 * 4);
  let wrong = 0;
  for (let i = 0; i < 22_050; i++) if (data.readInt16LE(i * 4) !== signal(44_100 + i, 0, 16) || data.readInt16LE(i * 4 + 2) !== signal(44_100 + i, 1, 16)) wrong++;
  expect(wrong).toBe(0);

  // The mix, too: saved, rendered for listening (its measurements come in a response header) and exported.
  await page.getByRole('button', { name: 'Add selection to mix' }).click();
  await expect(page.locator('.panel.mix .facts')).toHaveText('1 clip · 44,100 Hz, stereo · 0:00.500 (22,050 frames)');
  await page.getByRole('button', { name: 'Play mix' }).click();
  await expect(page.getByRole('button', { name: 'Stop mix' })).toBeVisible();
  await expect(page.locator('.panel.mix .mix-body > .status').first()).toContainText('Playing the mix as an export will hold it.');
  await page.getByRole('button', { name: 'Stop mix' }).click();
  await page.getByLabel('Mix format').selectOption('flac');
  await page.getByLabel('Mix quality').selectOption('16');
  await page.getByRole('button', { name: 'Export mix' }).click();
  const mixCard = page.locator('.panel.mix .result').first();
  await expect(mixCard.locator('.verdict')).toContainText('all 22,050 frames are identical to the mix.');
  const [mixFile] = await Promise.all([page.waitForEvent('download'), mixCard.getByRole('link', { name: 'Download' }).click()]);
  expect(mixFile.suggestedFilename()).toBe('Hosted Signal mix.flac');
  await page.getByRole('button', { name: 'Remove clip 1' }).click();
  await expect(page.locator('.panel.mix')).toContainText('Nothing in the mix yet.');
  expect(errors).toEqual([]);
});

test('carries a policy that lets it reach the local server and nothing else', async ({ page }) => {
  await page.goto(PAGE);
  const csp = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain(`connect-src ${SERVER};`);
  expect(csp).not.toContain('unsafe');
  const blocked = await page.evaluate(() => fetch('https://example.com/').then(() => 'reached', () => 'refused'));
  expect(blocked).toBe('refused');
});
