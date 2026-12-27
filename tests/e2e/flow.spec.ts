import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { signal, signalWav, wavData } from '../integration/helpers.ts';

const RATE = 44100;
const FRAMES = RATE * 8;

async function load(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByLabel('Audio or video file').setInputFiles({ name: 'Test Signal.wav', mimeType: 'audio/wav', buffer: signalWav(FRAMES, RATE, 2, 16) });
  await expect(page.getByRole('heading', { name: 'Test Signal' })).toBeVisible();
}

async function setTime(page: Page, label: string, value: string): Promise<void> {
  const box = page.getByLabel(label, { exact: true });
  await box.fill(value);
  await box.press('Enter');
}

test('type a range, export it, and the file holds exactly those frames', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(e.message));
  await load(page);

  await expect(page.locator('.editor .facts')).toContainText('PCM_S16LE 16-bit');
  await expect(page.locator('.editor .facts')).toContainText('0:08.000 (352,800 frames)');
  await expect(page.locator('.exact')).toContainText('Frames 0 to 352,800');

  await setTime(page, 'Start time', '0:02.500');
  await setTime(page, 'End time', '4.25');
  await expect(page.locator('.exact')).toContainText('Frames 110,250 to 187,425 of 352,800 at 44,100 Hz: 77,175 frames = 1.750000 s');
  await expect(page.getByLabel('Length', { exact: true })).toHaveValue('0:01.750');
  await expect(page.getByLabel('End time')).toHaveValue('0:04.250');

  // Nudges move on the millisecond grid.
  await page.getByRole('button', { name: 'start plus 1 milliseconds' }).click();
  await expect(page.getByLabel('Start time')).toHaveValue('0:02.501');
  await page.getByRole('button', { name: 'end minus 10 milliseconds' }).click();
  await expect(page.getByLabel('End time')).toHaveValue('0:04.240');
  await page.getByLabel('Start time').press('ArrowDown');
  await expect(page.getByLabel('Start time')).toHaveValue('0:02.500');
  await expect(page.locator('.exact')).toContainText('Frames 110,250 to 186,984');

  // Length moves the end.
  await setTime(page, 'Length', '250ms');
  await expect(page.getByLabel('End time')).toHaveValue('0:02.750');

  // A lossless 16-bit source defaults to a lossless 16-bit export.
  await expect(page.getByLabel('Format', { exact: true })).toHaveValue('flac');
  await expect(page.getByLabel('Quality', { exact: true })).toHaveValue('16');
  await page.getByLabel('Format', { exact: true }).selectOption('wav');
  await expect(page.getByLabel('Quality', { exact: true })).toHaveValue('16');
  await expect(page.getByLabel('File name', { exact: true })).toHaveValue('Test Signal 0m02.500s-0m02.750s');

  await page.getByRole('button', { name: 'Export sample' }).click();
  const card = page.locator('.editor .result').first();
  await expect(card.locator('.verdict')).toHaveText('Checked by decoding the file again: all 11,025 frames are identical to the cut.');
  await expect(card).toHaveClass(/ok/);

  const [download] = await Promise.all([page.waitForEvent('download'), card.getByRole('link', { name: 'Download' }).click()]);
  expect(download.suggestedFilename()).toBe('Test Signal 0m02.500s-0m02.750s.wav');
  const { fmt, data } = wavData(await readFile(await download.path()));
  expect(fmt).toEqual({ format: 1, channels: 2, sampleRate: RATE, bits: 16 });
  expect(data.length).toBe(11_025 * 4);
  let wrong = 0;
  for (let i = 0; i < 11_025; i++) {
    if (data.readInt16LE(i * 4) !== signal(110_250 + i, 0, 16) || data.readInt16LE(i * 4 + 2) !== signal(110_250 + i, 1, 16)) wrong++;
  }
  expect(wrong).toBe(0);
  expect(errors).toEqual([]);
});

test('bad input is refused with a reason, and nothing changes', async ({ page }) => {
  await load(page);
  await setTime(page, 'Start time', '0:01.000');
  await setTime(page, 'End time', '0:02.000');
  await setTime(page, 'End time', 'soon');
  await expect(page.locator('.status.error')).toContainText('is not a time');
  await expect(page.getByLabel('End time')).toHaveAttribute('aria-invalid', 'true');
  await setTime(page, 'End time', '0:00.500');
  await expect(page.locator('.status.error')).toContainText('The end must be after the start.');
  await expect(page.locator('.exact')).toContainText('Frames 44,100 to 88,200');
  await setTime(page, 'End time', '9:00');
  await expect(page.getByLabel('End time')).toHaveValue('0:08.000');
});

test('keys and the pointer set the range; the selection plays', async ({ page }) => {
  await load(page);
  const wave = page.locator('canvas.detail');
  const box = (await wave.boundingBox())!;
  // The whole 8 s source fits the view: a click a quarter of the way along is 2 s.
  await page.mouse.click(box.x + box.width / 4, box.y + 100);
  await expect(page.locator('.editor .transport .readout')).toHaveText(/Playhead 0:0[12]\.\d{3}/);
  await page.keyboard.press('i');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('o');
  const start = await page.getByLabel('Start time').inputValue();
  await expect(page.getByLabel('Length', { exact: true })).toHaveValue('0:02.000');
  expect(start).toMatch(/^0:0[12]\./);

  // Dragging on the wave, away from the edges, makes a new selection (5 s to 7 s).
  await page.mouse.move(box.x + (box.width * 5) / 8, box.y + 120);
  await page.mouse.down();
  await page.mouse.move(box.x + (box.width * 7) / 8, box.y + 120, { steps: 5 });
  await page.mouse.up();
  await expect(page.getByLabel('Start time')).toHaveValue(/^0:0[45]\.\d{3}$/);
  await expect(page.getByLabel('End time')).toHaveValue(/^0:0[67]\.\d{3}$/);

  // Dragging an edge moves only that edge: the end goes from 7 s to 7.5 s.
  const before = await page.getByLabel('Start time').inputValue();
  await page.mouse.move(box.x + (box.width * 7) / 8, box.y + 120);
  await page.mouse.down();
  await page.mouse.move(box.x + (box.width * 15) / 16, box.y + 120, { steps: 5 });
  await page.mouse.up();
  await expect(page.getByLabel('End time')).toHaveValue(/^0:07\.[45]\d{2}$/);
  await expect(page.getByLabel('Start time')).toHaveValue(before);

  await page.getByRole('button', { name: 'Play selection' }).click();
  await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible();
  await page.getByRole('button', { name: 'Stop' }).click();
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Zero crossing' }).first().click();
  await expect(page.locator('.editor > .status')).toContainText(/zero crossing/);
});

test('no sideways scroll at phone width', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await load(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
