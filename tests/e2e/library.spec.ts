import { expect, test } from '@playwright/test';
import type { SourceInfo } from '../../shared/protocol.ts';
import { signalWav } from '../integration/helpers.ts';

const RATE = 44100;
const ORIGIN = 'http://127.0.0.1:4318';

test('ranges are saved by name and come back; mixes are saved, loaded and deleted by name', async ({ page, request }) => {
  const errors: string[] = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(e.message));
  await request.put('/api/mix', { headers: { origin: ORIGIN }, data: { clips: [] } });
  for (const s of (await (await request.get('/api/mix/saved')).json()) as { id: string }[]) await request.delete(`/api/mix/saved/${s.id}`, { headers: { origin: ORIGIN } });
  await page.goto('/');
  await page.getByLabel('Audio or video file').setInputFiles({ name: 'Library.wav', mimeType: 'audio/wav', buffer: signalWav(RATE * 8, RATE, 2, 16) });
  await expect(page.getByRole('heading', { name: 'Library' })).toBeVisible();
  const editor = page.locator('.editor');
  const rangeStatus = editor.locator('.saved-ranges .status');
  const start = page.getByLabel('Start time', { exact: true });
  const end = page.getByLabel('End time', { exact: true });
  const setRange = async (from: string, to: string) => {
    await end.fill('0:08.000');
    await end.press('Enter');
    await start.fill(from);
    await start.press('Enter');
    await end.fill(to);
    await end.press('Enter');
  };

  // A range needs a name.
  await setRange('0:01.000', '0:02.500');
  await page.getByRole('button', { name: 'Save range' }).click();
  await expect(rangeStatus).toHaveText('Give the range a name of 1 to 80 characters.');
  await page.getByLabel('Name for the selected range').fill('  Hook  one ');
  await page.getByLabel('Name for the selected range').press('Enter');
  await expect(rangeStatus).toHaveText('Saved “Hook one”: 0:01.000 to 0:02.500 (frames 44,100 to 110,250).');
  await setRange('0:05.000', '0:05.250');
  await page.getByLabel('Name for the selected range').fill('Stab');
  await page.getByRole('button', { name: 'Save range' }).click();
  await expect(editor.locator('.ranges li')).toHaveCount(2);
  await expect(editor.locator('.ranges li').first()).toContainText('Hook one');
  await expect(editor.locator('.ranges li').first()).toContainText('0:01.000 to 0:02.500 · 0:01.500');

  // After a reload the ranges are still there, and one click selects the exact frames again.
  await page.reload();
  await page.locator('.recent li', { hasText: 'Library' }).getByRole('button', { name: 'Open' }).click();
  await expect(editor.locator('.ranges li')).toHaveCount(2);
  await page.getByRole('button', { name: 'Select the range Hook one' }).click();
  await expect(start).toHaveValue('0:01.000');
  await expect(end).toHaveValue('0:02.500');
  await expect(editor.locator('.exact')).toContainText('Frames 44,100 to 110,250');

  // Ranges go straight to the mix.
  const mix = page.locator('.panel.mix');
  const savedStatus = mix.locator(':scope > .status').first();
  await page.getByRole('button', { name: 'Add the range Hook one to the mix' }).click();
  await expect(rangeStatus).toHaveText('“Hook one”: Added to the mix as clip 1, starting at 0:00.000.');
  await page.getByRole('button', { name: 'Add the range Stab to the mix' }).click();
  await expect(mix.locator('.facts')).toHaveText('2 clips · 44,100 Hz, stereo · 0:01.750 (77,175 frames)');

  // Save the mix under a name, change it, save another, and load the first back.
  await expect(mix.getByLabel('Saved mixes')).toBeDisabled();
  await mix.getByRole('button', { name: 'Save mix as' }).click();
  await expect(savedStatus).toHaveText('Give the mix a name of 1 to 80 characters.');
  await mix.getByLabel('Name to save the mix under').fill('Two clips');
  await mix.getByRole('button', { name: 'Save mix as' }).click();
  await expect(savedStatus).toHaveText('Saved as “Two clips” with 2 clips. Later changes are not part of it until it is saved again under that name.');
  await page.getByRole('button', { name: 'Remove clip 2' }).click();
  await mix.getByLabel('Name to save the mix under').fill('One clip');
  await mix.getByLabel('Name to save the mix under').press('Enter');
  await expect(savedStatus).toHaveText(/^Saved as “One clip” with 1 clip\./);
  await expect(mix.getByLabel('Saved mixes').locator('option')).toHaveText(['One clip (1 clip)', 'Two clips (2 clips)']);

  await mix.getByLabel('Saved mixes').selectOption({ label: 'Two clips (2 clips)' });
  await mix.getByRole('button', { name: 'Load mix' }).click();
  await expect(savedStatus).toHaveText('Loaded “Two clips”. The mix that was here can be brought back with Undo.');
  await expect(mix.locator('.clip')).toHaveCount(2);
  await mix.getByRole('button', { name: 'Undo' }).click();
  await expect(mix.locator('.clip')).toHaveCount(1);

  // Deleting a saved mix leaves the working mix alone; deleting a range leaves the audio alone.
  await mix.getByLabel('Saved mixes').selectOption({ label: 'One clip (1 clip)' });
  await mix.getByRole('button', { name: 'Delete saved' }).click();
  await expect(savedStatus).toHaveText('The saved mix “One clip” was deleted. The mix being worked on is untouched.');
  await expect(mix.getByLabel('Saved mixes').locator('option')).toHaveText(['Two clips (2 clips)']);
  await expect(mix.locator('.clip')).toHaveCount(1);
  await page.getByRole('button', { name: 'Delete the range Stab' }).click();
  await expect(rangeStatus).toHaveText('“Stab” was deleted. The audio is untouched.');
  await expect(editor.locator('.ranges li')).toHaveCount(1);

  // A saved mix whose source is deleted loads empty, and says why.
  const src = ((await (await request.get('/api/sources')).json()) as SourceInfo[]).find((s) => s.title === 'Library')!;
  expect(src.ranges.map((r) => r.name)).toEqual(['Hook one']);
  await request.delete(`/api/sources/${src.id}`, { headers: { origin: ORIGIN } });
  await page.reload();
  await mix.getByRole('button', { name: 'Load mix' }).click();
  await expect(savedStatus).toHaveText('Loaded “Two clips”. 2 of its clips were left out: their sources are no longer loaded.');
  await expect(mix).toContainText('Nothing in the mix yet.');
  expect(errors).toEqual([]);
});
