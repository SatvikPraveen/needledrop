import { expect, test } from '@playwright/test';
import type { SourceInfo } from '../../shared/protocol.ts';
import { clickWav } from '../integration/helpers.ts';

const RATE = 44100;
const ORIGIN = 'http://127.0.0.1:4318';

test('a tempo is estimated, drawn as a grid, and edges are placed on its beats', async ({ page, request }) => {
  const errors: string[] = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  // Clicks every half second (120 BPM), the first half a second in.
  await page.getByLabel('Audio or video file').setInputFiles({ name: 'Clicks.wav', mimeType: 'audio/wav', buffer: clickWav(RATE, 30, 120, RATE / 2) });
  await expect(page.getByRole('heading', { name: 'Clicks' })).toBeVisible();
  const editor = page.locator('.editor');
  const tempoStatus = editor.locator('.tempo .status');
  const bpm = page.getByLabel('Tempo in beats per minute');
  const start = page.getByLabel('Start time', { exact: true });
  const end = page.getByLabel('End time', { exact: true });

  // Without a grid the beat tools say what to do.
  await page.getByRole('button', { name: 'Make the selection 2 bars long' }).click();
  await expect(tempoStatus).toHaveText('There is no beat grid yet: press “Detect tempo”, or type a tempo.');

  await page.getByRole('button', { name: 'Detect tempo' }).click();
  await expect(tempoStatus).toHaveText(/^Estimated (119\.9\d|120\.0\d) BPM from 0:00\.000 to 0:30\.000\. The pulse is clear \(regularity 0\.\d\d of 1\)\./);
  expect(Math.abs(Number(await bpm.inputValue()) - 120)).toBeLessThan(0.05);
  // The first beat found is within 6 ms of a click (clicks fall on every half second).
  const found = ((await (await request.get('/api/sources')).json()) as SourceInfo[]).find((s) => s.title === 'Clicks')!;
  const off = found.grid!.anchor % (RATE / 2);
  expect(Math.min(off, RATE / 2 - off)).toBeLessThan(RATE * 0.006);

  // The tempo is known here: type it, and say where a bar starts.
  await bpm.fill('120');
  await bpm.press('Enter');
  const anchor = page.getByLabel('Time of the first beat of a bar');
  await anchor.fill('0:00.500');
  await anchor.press('Enter');
  await expect(tempoStatus).toHaveText('The grid is 120 BPM with a bar starting at 0:00.500.');

  // An edge goes to the nearest beat, and the selection to a length in bars from there.
  await start.fill('0:01.020');
  await start.press('Enter');
  await page.getByRole('button', { name: 'Move the start to the nearest beat' }).click();
  await expect(start).toHaveValue('0:01.000');
  await expect(editor.locator(':scope > .status')).toHaveText('The start is on the beat at 0:01.000, 882 frames from where it was.');
  await page.getByRole('button', { name: 'Make the selection 2 bars long' }).click();
  await expect(end).toHaveValue('0:05.000');
  await expect(tempoStatus).toHaveText('The selection is 2 bars (8 beats) long, from beat to beat.');

  // Dragging near beats takes their frames: 3.02 s and 7.03 s are within a pixel of the beats at 3 s and 7 s.
  await page.getByRole('button', { name: 'Whole source' }).click();
  const drag = async (from: number, to: number) => {
    // Measured each time: the page may have scrolled since.
    await editor.locator('canvas.detail').scrollIntoViewIfNeeded();
    const box = (await editor.locator('canvas.detail').boundingBox())!;
    const x = (seconds: number) => box.x + (box.width * seconds) / 30;
    const y = box.y + box.height * 0.6;
    await page.mouse.move(x(from), y);
    await page.mouse.down();
    await page.mouse.move(x((from + to) / 2), y, { steps: 4 });
    await page.mouse.move(x(to), y, { steps: 4 });
    await page.mouse.up();
  };
  await drag(3.02, 7.03);
  await expect(start).toHaveValue('0:03.000');
  await expect(end).toHaveValue('0:07.000');
  // With snapping off the edges stay under the pointer.
  await page.getByLabel('Snap to beats').uncheck();
  await drag(10.2, 12.2);
  await expect(start).not.toHaveValue('0:10.000');
  await expect(start).toHaveValue(/^0:10\.[12]\d\d$/);

  // Octave buttons, and the grid is kept with the source.
  await page.getByRole('button', { name: 'Tempo ×2' }).click();
  await expect(tempoStatus).toHaveText('The tempo is now 240.00 BPM.');
  await page.getByRole('button', { name: 'Tempo ×2' }).click();
  await expect(tempoStatus).toHaveText('That would be 480.00 BPM; the tempo must be between 30 and 300.');
  await page.getByRole('button', { name: 'Tempo ÷2' }).click();
  await expect(bpm).toHaveValue('120');
  const kept = ((await (await request.get('/api/sources')).json()) as SourceInfo[]).find((s) => s.title === 'Clicks')!;
  expect(kept.grid).toEqual({ bpm: 120, anchor: RATE / 2, beatsPerBar: 4 });

  await page.getByRole('button', { name: 'Clear grid' }).click();
  await expect(tempoStatus).toHaveText('The beat grid was removed.');
  await expect(bpm).toHaveValue('');
  expect(errors).toEqual([]);
  await request.delete(`/api/sources/${kept.id}`, { headers: { origin: ORIGIN } });
});
