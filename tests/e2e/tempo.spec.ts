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

test('clips are synced to the mix tempo by speed, land on its beats, and take a pitch shift', async ({ page, request }) => {
  await request.put('/api/mix', { headers: { origin: ORIGIN }, data: { clips: [] } });
  await page.goto('/');
  // Clicks every half second (120 BPM), the first half a second in.
  await page.getByLabel('Audio or video file').setInputFiles({ name: 'Pulse.wav', mimeType: 'audio/wav', buffer: clickWav(RATE, 20, 120, RATE / 2) });
  await expect(page.getByRole('heading', { name: 'Pulse' })).toBeVisible();
  const mix = page.locator('.panel.mix');
  const mixStatus = mix.locator('.mix-body > .status').first();
  const setTime = async (label: string, value: string) => {
    await page.getByLabel(label, { exact: true }).fill(value);
    await page.getByLabel(label, { exact: true }).press('Enter');
  };
  const addRange = async (start: string, end: string) => {
    await setTime('End time', '0:20.000');
    await setTime('Start time', start);
    await setTime('End time', end);
    await page.getByRole('button', { name: 'Add selection to mix' }).click();
  };

  // A clip of a source without a grid cannot be synced, and the page says what to do.
  await addRange('0:01.000', '0:05.000');
  await page.getByRole('button', { name: 'Sync clip 1 to the mix tempo' }).click();
  await expect(mixStatus).toHaveText('“Pulse” has no beat grid. Open it with “Show in source”, press “Detect tempo” or type its tempo, then sync again.');

  // Give the source its grid; the mix panel knows at once.
  const bpm = page.getByLabel('Tempo in beats per minute');
  await bpm.fill('120');
  await bpm.press('Enter');
  const anchor = page.getByLabel('Time of the first beat of a bar');
  await anchor.fill('0:00.500');
  await anchor.press('Enter');
  await expect(page.locator('.editor .tempo .status')).toHaveText('The grid is 120 BPM with a bar starting at 0:00.500.');
  await page.getByRole('button', { name: 'Sync clip 1 to the mix tempo' }).click();
  await expect(mixStatus).toHaveText('The mix takes its tempo from this clip: 120 BPM. Clip 1 plays at 100% of its speed (120.00 to 120 BPM). Its beats already fell on the mix’s.');
  await expect(page.getByLabel('Mix tempo (BPM)')).toHaveValue('120');

  // A faster mix: the clip is sped up to it and is shorter by exactly the ratio.
  const mixBpm = page.getByLabel('Mix tempo (BPM)');
  await mixBpm.fill('150');
  await mixBpm.press('Tab');
  await expect(mixStatus).toHaveText('The mix is at 150 BPM: beat lines are drawn from its start, and a dragged clip takes the frame of a beat it comes near.');
  await page.getByRole('button', { name: 'Sync clip 1 to the mix tempo' }).click();
  await expect(mixStatus).toHaveText('Clip 1 plays at 125% of its speed (120.00 to 150 BPM). Its beats already fell on the mix’s.');
  await expect(mix.locator('.facts')).toHaveText('1 clip · 44,100 Hz, mono · 0:03.200 (141,120 frames)');
  await expect(page.getByLabel('Clip 1 speed in percent')).toHaveValue('125');

  // A second clip that starts 100 ms before a beat is sped up and moved so that its beats meet the mix's.
  await addRange('0:02.100', '0:04.000');
  await expect(page.getByLabel('Clip 2 starts at')).toHaveValue('0:03.200');
  await page.getByRole('button', { name: 'Sync clip 2 to the mix tempo' }).click();
  await expect(mixStatus).toHaveText('Clip 2 plays at 125% of its speed (120.00 to 150 BPM). It was moved 80.0 ms later so that its beats fall on the mix’s.');
  await expect(page.getByLabel('Clip 2 starts at')).toHaveValue('0:03.280');

  // In the file, every click of both clips is on a beat of the mix (every 0.4 s), within the stretch's reach.
  await page.getByLabel('Mix format').selectOption('wav');
  await page.getByLabel('Mix quality').selectOption('f32');
  await page.getByRole('button', { name: 'Export mix' }).click();
  const card = mix.locator('.result').first();
  await expect(card.locator('.verdict')).toContainText('frames are identical to the mix');
  await expect(card.locator('.resampled li')).toHaveCount(2);
  await expect(card.locator('.resampled li').first()).toHaveText('“Pulse” plays at 125% of its speed: 176,400 source frames became 141,120 frames of the mix, time-stretched to 125% speed. Its samples are no longer those of the source.');
  const [download] = await Promise.all([page.waitForEvent('download'), card.getByRole('link', { name: 'Download' }).click()]);
  const { readFile } = await import('node:fs/promises');
  const { wavData } = await import('../integration/helpers.ts');
  const { data } = wavData(await readFile(await download.path()));
  const frames = data.length / 4;
  const beat = RATE * 0.4;
  let checked = 0;
  for (let k = 0; k * beat < frames - 2000; k++) {
    // Clip 1 ends at 3.2 s and clip 2 begins at 3.28 s with its first click at 3.6 s: no click on the beat at 3.2 s.
    if (k === 8) continue;
    const want = k * beat;
    let peak = Math.max(0, want - 4000);
    for (let i = peak; i < Math.min(frames, want + 4000); i++) if (Math.abs(data.readFloatLE(i * 4)) > Math.abs(data.readFloatLE(peak * 4))) peak = i;
    expect(Math.abs(data.readFloatLE(peak * 4))).toBeGreaterThan(0.15);
    expect(Math.abs(peak - want)).toBeLessThan(RATE * 0.012);
    checked++;
  }
  expect(checked).toBeGreaterThanOrEqual(11);

  // Pitch is typed per clip, and everything is kept with the mix.
  const pitch = page.getByLabel('Clip 1 pitch in semitones');
  await pitch.fill('3');
  const saved = page.waitForResponse((r) => r.url().endsWith('/api/mix') && r.request().method() === 'PUT');
  await pitch.press('Tab');
  await saved;
  await expect(mix.locator('.clip').first()).toContainText('at 125% of its speed · pitch +3 semitones');
  await page.reload();
  await expect(page.getByLabel('Clip 1 pitch in semitones')).toHaveValue('3');
  await expect(page.getByLabel('Clip 2 speed in percent')).toHaveValue('125');
  await expect(page.getByLabel('Mix tempo (BPM)')).toHaveValue('150');

  const src = ((await (await request.get('/api/sources')).json()) as SourceInfo[]).find((s) => s.title === 'Pulse')!;
  await request.delete(`/api/sources/${src.id}`, { headers: { origin: ORIGIN } });
});
