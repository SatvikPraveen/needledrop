import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { signal, signalWav, wavData } from '../integration/helpers.ts';

const RATE = 44100;
const ORIGIN = 'http://127.0.0.1:4318';

test.beforeEach(async ({ request }) => {
  // The server keeps one mix: start each test from an empty one.
  const res = await request.put('/api/mix', { headers: { origin: ORIGIN }, data: { sampleRate: 0, clips: [], masterGainDb: 0, avoidClipping: true } });
  expect(res.status()).toBe(200);
});

async function load(page: Page, name = 'Test Signal', rate = RATE, channels = 2): Promise<void> {
  await page.getByLabel('Audio or video file').setInputFiles({ name: `${name}.wav`, mimeType: 'audio/wav', buffer: signalWav(rate * 8, rate, channels, 16) });
  await expect(page.getByRole('heading', { name })).toBeVisible();
}

async function setTime(page: Page, label: string, value: string): Promise<void> {
  const box = page.getByLabel(label, { exact: true });
  await box.fill(value);
  await box.press('Enter');
}

async function addRange(page: Page, start: string, end: string): Promise<void> {
  await setTime(page, 'Start time', start);
  await setTime(page, 'End time', end);
  await page.getByRole('button', { name: 'Add selection to mix' }).click();
}

const mixPanel = (page: Page) => page.locator('.panel.mix');
const facts = (page: Page) => mixPanel(page).locator('.facts');
const mixStatus = (page: Page) => mixPanel(page).locator('.mix-body > .status').first();

test('two selections become a mix whose file holds exactly those frames, one after the other', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  await expect(mixPanel(page)).toContainText('Nothing in the mix yet.');
  await load(page);

  await addRange(page, '0:01.000', '0:02.000');
  await expect(page.locator('.editor > .status')).toHaveText('Added to the mix as clip 1, starting at 0:00.000.');
  await addRange(page, '0:05.000', '0:05.500');
  await expect(page.locator('.editor > .status')).toHaveText('Added to the mix as clip 2, starting at 0:01.000.');
  await expect(facts(page)).toHaveText('2 clips · 44,100 Hz, stereo · 0:01.500 (66,150 frames)');
  await expect(mixPanel(page).locator('.clip')).toHaveCount(2);
  await expect(mixPanel(page).locator('.clip').nth(1)).toContainText('0:05.000 to 0:05.500 of the source · 0:00.500 long, ends at 0:01.500');
  await expect(page.getByLabel('Clip 2 starts at')).toHaveValue('0:01.000');
  await expect(mixPanel(page)).toContainText('Every clip is at this sample rate: nothing is resampled.');

  await expect(page.getByLabel('Mix file name')).toHaveValue('Test Signal mix');
  await page.getByLabel('Mix format').selectOption('wav');
  await page.getByLabel('Mix quality').selectOption('16');
  await page.getByRole('button', { name: 'Export mix' }).click();
  const card = mixPanel(page).locator('.result').first();
  await expect(card.locator('.verdict')).toHaveText('Checked by decoding the file again: all 66,150 frames are identical to the mix. Its highest sample is at 0.0 dBFS.');
  await expect(card).toHaveClass(/ok/);
  await expect(card.locator('.meta').first()).toContainText('0:01.500 · 2 clips · 44,100 Hz, stereo · WAV 16-bit');

  const [download] = await Promise.all([page.waitForEvent('download'), card.getByRole('link', { name: 'Download' }).click()]);
  expect(download.suggestedFilename()).toBe('Test Signal mix.wav');
  const { fmt, data } = wavData(await readFile(await download.path()));
  expect(fmt).toEqual({ format: 1, channels: 2, sampleRate: RATE, bits: 16 });
  expect(data.length).toBe(66_150 * 4);
  let wrong = 0;
  for (let i = 0; i < 66_150; i++) {
    const from = i < 44_100 ? 44_100 + i : 220_500 + (i - 44_100);
    if (data.readInt16LE(i * 4) !== signal(from, 0, 16) || data.readInt16LE(i * 4 + 2) !== signal(from, 1, 16)) wrong++;
  }
  expect(wrong).toBe(0);
  expect(errors).toEqual([]);
});

test('clips are placed by typed time, by keys, after one another and as a crossfade; the mix is kept', async ({ page }) => {
  await page.goto('/');
  await load(page);
  await addRange(page, '0:01.000', '0:02.000');
  await addRange(page, '0:05.000', '0:05.500');

  const at2 = page.getByLabel('Clip 2 starts at');
  await at2.fill('0:02.000');
  await at2.press('Enter');
  await expect(facts(page)).toContainText('0:02.500 (110,250 frames)');
  await expect(at2).toBeFocused();
  await at2.press('ArrowDown');
  await expect(at2).toHaveValue('0:01.999');
  await at2.press('Shift+ArrowUp');
  await expect(at2).toHaveValue('0:02.009');

  await at2.fill('later');
  await at2.press('Enter');
  await expect(mixStatus(page)).toContainText('is not a time');
  await expect(at2).toHaveAttribute('aria-invalid', 'true');
  await expect(facts(page)).toContainText('0:02.509');

  await page.getByRole('button', { name: 'Place clip 2 after the clip before it' }).click();
  await expect(page.getByLabel('Clip 2 starts at')).toHaveValue('0:01.000');
  await expect(page.getByRole('button', { name: 'Place clip 1 after the clip before it' })).toBeDisabled();

  await page.getByLabel('Crossfade length (ms)').fill('200');
  await page.getByRole('button', { name: 'Crossfade clip 2 with the clip before it' }).click();
  await expect(page.getByLabel('Clip 2 starts at')).toHaveValue('0:00.800');
  await expect(page.getByLabel('Clip 1 fade out, in ms')).toHaveValue('200');
  await expect(page.getByLabel('Clip 2 fade in, in ms')).toHaveValue('200');
  await expect(mixStatus(page)).toHaveText('The two clips overlap by 8,820 frames (200 ms): the first fades out while the second fades in.');
  await expect(facts(page)).toHaveText('2 clips · 44,100 Hz, stereo · 0:01.300 (57,330 frames)');

  // A crossfade cannot be longer than the shorter clip (500 ms).
  await page.getByLabel('Crossfade length (ms)').fill('900');
  await page.getByRole('button', { name: 'Crossfade clip 2 with the clip before it' }).click();
  await expect(mixStatus(page)).toContainText('The shorter clip is only 500 ms long, so the crossfade is 500 ms.');
  await expect(page.getByLabel('Clip 2 starts at')).toHaveValue('0:00.500');

  const gain = page.getByLabel('Clip 1 gain in dB');
  await gain.fill('40');
  await gain.press('Tab');
  await expect(mixStatus(page)).toHaveText('The gain in dB must be between -60 and 24.');
  await gain.fill('-6');
  await gain.press('Tab');
  await expect(mixStatus(page)).toBeHidden();

  // A clip that starts before another moves up the list.
  await page.getByRole('button', { name: 'Duplicate clip 1' }).click();
  await expect(mixPanel(page).locator('.clip')).toHaveCount(3);
  await expect(page.getByLabel('Clip 3 starts at')).toHaveValue('0:01.000');
  await page.getByLabel('Clip 3 starts at').fill('0');
  const saved = page.waitForResponse((r) => r.url().endsWith('/api/mix') && r.request().method() === 'PUT');
  await page.getByLabel('Clip 3 starts at').press('Enter');
  expect((await saved).status()).toBe(200);
  await expect(page.getByLabel('Clip 2 starts at')).toHaveValue('0:00.000');
  await expect(page.getByLabel('Clip 3 starts at')).toHaveValue('0:00.500');

  // The mix is kept by the server: it is there after loading the page again.
  await page.reload();
  await expect(mixPanel(page).locator('.clip')).toHaveCount(3);
  await expect(page.getByLabel('Clip 1 gain in dB')).toHaveValue('-6');
  await expect(page.getByLabel('Clip 3 fade in, in ms')).toHaveValue('500');

  // "Show in source" opens the source on the clip's range.
  await mixPanel(page).locator('.clip').nth(2).getByRole('button', { name: 'Show in source' }).click();
  await expect(page.getByLabel('Start time')).toHaveValue('0:05.000');
  await expect(page.getByLabel('End time')).toHaveValue('0:05.500');

  await page.getByRole('button', { name: 'Remove clip 2' }).click();
  await expect(mixPanel(page).locator('.clip')).toHaveCount(2);
});

test('the mix plays as rendered, a clip drags along the timeline, and clipping is measured', async ({ page }) => {
  await page.goto('/');
  await load(page);
  await addRange(page, '0:01.000', '0:02.000');
  await addRange(page, '0:05.000', '0:06.000');

  await page.getByRole('button', { name: 'Play mix' }).click();
  await expect(page.getByRole('button', { name: 'Stop mix' })).toBeVisible();
  await expect(mixStatus(page)).toHaveText(/^Playing the mix as an export will hold it\. Its highest sample is at 0\.0 dBFS\. Loudness −?\d+\.\d LUFS\.$/);
  await expect(mixPanel(page).locator('.transport .readout')).not.toHaveText('Playhead 0:00.000');
  // Starting the source stops the mix, and the other way round.
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Play mix' })).toBeVisible();
  await page.getByRole('button', { name: 'Play mix' }).click();
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Stop mix' }).click();
  // A dragged clip is also pulled to the playhead: put that at the start, out of the way.
  await page.getByRole('button', { name: 'To the start' }).click();
  await expect(mixPanel(page).locator('.transport .readout')).toHaveText('Playhead 0:00.000');

  // The view shows 2 s of mix plus 6 %: drag the second clip (second row) left by a quarter of the width.
  const canvas = mixPanel(page).locator('canvas.timeline');
  await canvas.scrollIntoViewIfNeeded();
  const box = (await canvas.boundingBox())!;
  const y = box.y + 22 + 58 + 29;
  await page.mouse.move(box.x + box.width * 0.7, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.45, y, { steps: 6 });
  await page.mouse.up();
  await expect(page.getByLabel('Clip 2 starts at')).toHaveValue(/^0:00\.4[5-9]\d$/);
  // Dropped a few pixels from the start of the mix, it takes frame 0 exactly.
  const startsAt = Number((await page.getByLabel('Clip 2 starts at').inputValue()).slice(2));
  const moved = (await canvas.boundingBox())!;
  // The view now shows the mix (the clip's start plus its second) plus 6 %.
  const blockLeft = (startsAt / ((startsAt + 1) * 1.06)) * moved.width;
  await page.mouse.move(moved.x + blockLeft + moved.width * 0.2, y);
  await page.mouse.down();
  await page.mouse.move(moved.x + moved.width * 0.3, y, { steps: 6 });
  await page.mouse.move(moved.x + moved.width * 0.2 + 3, y, { steps: 3 });
  await page.mouse.up();
  await expect(page.getByLabel('Clip 1 starts at')).toHaveValue('0:00.000');
  await expect(page.getByLabel('Clip 2 starts at')).toHaveValue('0:00.000');

  // Two full-scale signals on top of each other: lowered when asked, counted when not.
  await page.getByLabel('Mix format').selectOption('flac');
  await page.getByLabel('Mix quality').selectOption('16');
  await page.getByRole('button', { name: 'Export mix' }).click();
  const lowered = mixPanel(page).locator('.result').first();
  await expect(lowered.locator('.verdict')).toContainText('Its highest sample is at −0.1 dBFS. The whole mix was lowered by');
  await expect(lowered).not.toHaveClass(/warn/);
  await page.getByLabel('Avoid clipping').uncheck();
  await page.getByRole('button', { name: 'Export mix' }).click();
  await expect(mixPanel(page).locator('.result')).toHaveCount(2);
  const clipped = mixPanel(page).locator('.result').first();
  await expect(clipped).toHaveClass(/warn/);
  await expect(clipped.locator('.verdict')).toContainText(/[\d,]+ of its samples are above full scale\. In this file they are clipped\./);
});

test('sources at two sample rates mix at either; deleting a source takes its clips along', async ({ page }) => {
  await page.goto('/');
  await load(page, 'Mono 48k', 48000, 1);
  await addRange(page, '0:01.000', '0:02.000');
  await load(page, 'Stereo 44k');
  await addRange(page, '0:03.000', '0:03.500');
  await expect(facts(page)).toHaveText('2 clips · 48,000 Hz, stereo · 0:01.500 (72,000 frames)');
  await expect(mixPanel(page)).toContainText('1 of the 2 clips is at another sample rate and is resampled to 48,000 Hz by ffmpeg; the others are used as they are.');
  await expect(mixPanel(page).locator('.clip').nth(1)).toContainText('resampled from 44,100 Hz');

  await page.getByLabel('Sample rate').selectOption('44100');
  await expect(facts(page)).toHaveText('2 clips · 44,100 Hz, stereo · 0:01.500 (66,150 frames)');
  await expect(page.getByLabel('Clip 2 starts at')).toHaveValue('0:01.000');
  await expect(mixStatus(page)).toHaveText('The mix is now 44,100 Hz. Each clip starts at the frame nearest to where it was.');

  await page.getByLabel('Mix format').selectOption('wav');
  await page.getByRole('button', { name: 'Export mix' }).click();
  const card = mixPanel(page).locator('.result').first();
  await expect(card.locator('.verdict')).toContainText('it holds 66,150 frames, the exact length');
  await expect(card.locator('.resampled li')).toHaveText(/^“Mono 48k” was resampled from 48,000 Hz: 48,000 source frames became 44,100 frames of the mix/);

  // Delete the 48 kHz source: its clip leaves the mix.
  await page.locator('.recent li', { hasText: 'Mono 48k' }).getByRole('button', { name: 'Delete' }).click();
  await expect(page.locator('.panel[aria-labelledby="source-h"] > .status')).toHaveText('Deleted “Mono 48k”. The clip of it in the mix was removed too.');
  await expect(facts(page)).toHaveText('1 clip · 44,100 Hz, stereo · 0:01.500 (66,150 frames)');
  await expect(mixPanel(page).locator('.clip')).toHaveCount(1);
});

test('a clip is split at the playhead, changes are undone and redone, and pan and reverse reach the file', async ({ page }) => {
  await page.goto('/');
  await load(page);
  await addRange(page, '0:01.000', '0:02.000');
  const undo = mixPanel(page).getByRole('button', { name: 'Undo' });
  const redo = mixPanel(page).getByRole('button', { name: 'Redo' });
  await expect(undo).toBeEnabled();
  await expect(redo).toBeDisabled();

  // Without the playhead inside the clip there is nothing to cut.
  await page.getByRole('button', { name: 'Split clip 1 at the playhead' }).click();
  await expect(mixStatus(page)).toHaveText('Put the playhead inside this clip first: the clip is cut where the playhead is.');

  // The ruler above the clips places the playhead.
  const box = (await mixPanel(page).locator('canvas.timeline').boundingBox())!;
  await page.mouse.click(box.x + box.width * 0.4, box.y + 8);
  const readout = (await mixPanel(page).locator('.transport .readout').textContent())!;
  const where = /Playhead (\d+:\d\d\.\d{3})/.exec(readout)![1]!;
  expect(where).not.toBe('0:00.000');
  await page.getByRole('button', { name: 'Split clip 1 at the playhead' }).click();
  await expect(mixPanel(page).locator('.clip')).toHaveCount(2);
  await expect(page.getByLabel('Clip 2 starts at')).toHaveValue(where);
  await expect(mixStatus(page)).toHaveText(`Cut in two at ${where}. Together the two clips hold the same frames as before.`);
  await expect(facts(page)).toHaveText('2 clips · 44,100 Hz, stereo · 0:01.000 (44,100 frames)');

  // The two halves are the clip: the file still holds the source's frames, bit for bit.
  await page.getByLabel('Mix format').selectOption('wav');
  await page.getByLabel('Mix quality').selectOption('16');
  await page.getByRole('button', { name: 'Export mix' }).click();
  await expect(mixPanel(page).locator('.result').first().locator('.verdict')).toContainText('all 44,100 frames are identical to the mix');
  let [download] = await Promise.all([page.waitForEvent('download'), mixPanel(page).locator('.result').first().getByRole('link', { name: 'Download' }).click()]);
  let data = wavData(await readFile(await download.path())).data;
  let wrong = 0;
  for (let i = 0; i < 44_100; i++) {
    if (data.readInt16LE(i * 4) !== signal(44_100 + i, 0, 16) || data.readInt16LE(i * 4 + 2) !== signal(44_100 + i, 1, 16)) wrong++;
  }
  expect(wrong).toBe(0);

  // Undo takes the split back, redo makes it again; the keys do the same.
  await undo.click();
  await expect(mixPanel(page).locator('.clip')).toHaveCount(1);
  await expect(mixStatus(page)).toHaveText('Undone. The mix has 1 clip.');
  await redo.click();
  await expect(mixPanel(page).locator('.clip')).toHaveCount(2);
  await undo.focus();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(mixPanel(page).locator('.clip')).toHaveCount(1);
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(mixPanel(page).locator('.clip')).toHaveCount(2);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(mixPanel(page).locator('.clip')).toHaveCount(1);

  // An emptied mix can be brought back.
  await page.getByRole('button', { name: 'Remove clip 1' }).click();
  await expect(mixPanel(page)).toContainText('Nothing in the mix yet.');
  await undo.click();
  await expect(mixPanel(page).locator('.clip')).toHaveCount(1);
  await expect(facts(page)).toHaveText('1 clip · 44,100 Hz, stereo · 0:01.000 (44,100 frames)');

  // Backwards and all the way right: the left side is silent, the right holds the frames from last to first.
  await page.getByLabel('Play clip 1 backwards').check();
  const pan = page.getByLabel('Clip 1 pan', { exact: true });
  await pan.fill('100');
  await pan.press('Tab');
  await expect(mixPanel(page).locator('.clip').first()).toContainText('played backwards · panned 100% right');
  await page.getByRole('button', { name: 'Export mix' }).click();
  await expect(mixPanel(page).locator('.result')).toHaveCount(2);
  [download] = await Promise.all([page.waitForEvent('download'), mixPanel(page).locator('.result').first().getByRole('link', { name: 'Download' }).click()]);
  data = wavData(await readFile(await download.path())).data;
  wrong = 0;
  for (let i = 0; i < 44_100; i++) {
    if (data.readInt16LE(i * 4) !== 0 || data.readInt16LE(i * 4 + 2) !== signal(88_199 - i, 1, 16)) wrong++;
  }
  expect(wrong).toBe(0);

  // The saved mix holds both settings.
  await page.reload();
  await expect(page.getByLabel('Play clip 1 backwards')).toBeChecked();
  await expect(page.getByLabel('Clip 1 pan', { exact: true })).toHaveValue('100');
  await expect(mixPanel(page).getByRole('button', { name: 'Undo' })).toBeDisabled();
});

test('loudness is measured, a target is reached with one gain, and clips are matched to one another', async ({ page }) => {
  await page.goto('/');
  await load(page);

  // A sample: lowered to a target, and the card says from what to what.
  await setTime(page, 'Start time', '0:01.000');
  await setTime(page, 'End time', '0:03.000');
  const editor = page.locator('.editor');
  await editor.getByLabel('Loudness target (LUFS)').fill('-20');
  await editor.getByLabel('Format', { exact: true }).selectOption('wav');
  await editor.getByRole('button', { name: 'Export sample' }).click();
  const sample = editor.locator('.result').first();
  await expect(sample.locator('.loudness')).toHaveText(/^Lowered by \d+\.\d dB, from −?\d+\.\d LUFS to −20\.0 LUFS\.$/);
  await editor.getByLabel('Loudness target (LUFS)').fill('-2');
  await editor.getByRole('button', { name: 'Export sample' }).click();
  // Out of range: the browser holds the form back, and nothing is exported.
  expect(await editor.getByLabel('Loudness target (LUFS)').evaluate((el: HTMLInputElement) => el.validity.rangeOverflow)).toBe(true);
  await expect(editor.locator('.result')).toHaveCount(1);
  await editor.getByLabel('Loudness target (LUFS)').fill('');

  // Two clips of the same sound, one 6 dB down: matching brings the other down to it.
  await page.getByRole('button', { name: 'Add selection to mix' }).click();
  await page.getByRole('button', { name: 'Add selection to mix' }).click();
  const gain2 = page.getByLabel('Clip 2 gain in dB');
  await gain2.fill('-6');
  await gain2.press('Tab');
  await mixPanel(page).getByRole('button', { name: 'Match clip loudness' }).click();
  await expect(mixStatus(page)).toHaveText(/^Matched to clip 2 at −?\d+\.\d LUFS\. Gain changed: clip 1 −6\.0 dB\.$/);
  await expect(page.getByLabel('Clip 1 gain in dB')).toHaveValue('-6');

  // The mix: a target that is kept with the mix and reported with the file.
  const target = page.getByLabel('Mix loudness target (LUFS)');
  await target.fill('-18');
  const saved = page.waitForResponse((r) => r.url().endsWith('/api/mix') && r.request().method() === 'PUT');
  await target.press('Tab');
  await saved;
  await page.getByLabel('Mix format').selectOption('wav');
  await page.getByRole('button', { name: 'Export mix' }).click();
  await expect(mixPanel(page).locator('.result').first().locator('.loudness')).toHaveText(/^Loudness −18\.0 LUFS; the target of −18\.0 LUFS asked for a gain of −\d+\.\d dB\.$/);
  await page.reload();
  await expect(page.getByLabel('Mix loudness target (LUFS)')).toHaveValue('-18');
});

test('the mix fits a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto('/');
  await load(page);
  await addRange(page, '0:01.000', '0:02.000');
  await addRange(page, '0:05.000', '0:05.500');
  await expect(mixPanel(page).locator('.clip')).toHaveCount(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
