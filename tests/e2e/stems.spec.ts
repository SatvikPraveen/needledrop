import { expect, test } from '@playwright/test';
import { signalWav } from '../integration/helpers.ts';

const RATE = 44100;

// The server of these tests runs tests/tools/fake-demucs.mjs in place of Demucs.
test('a source is separated into stems that load as sources and can be opened and mixed', async ({ page, request }) => {
  const errors: string[] = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(e.message));
  await request.put('/api/mix', { headers: { origin: 'http://127.0.0.1:4318' }, data: { clips: [] } });
  await page.goto('/');
  await page.getByLabel('Audio or video file').setInputFiles({ name: 'Anthem.wav', mimeType: 'audio/wav', buffer: signalWav(RATE * 3, RATE, 2, 16) });
  await expect(page.getByRole('heading', { name: 'Anthem', exact: true })).toBeVisible();
  const stems = page.locator('.editor .stems');
  await expect(stems.locator('.hint')).toContainText('A stem is an estimate, not samples of the source.');

  await stems.getByRole('button', { name: 'Separate into stems' }).click();
  // The stand-in model is done in a moment, so the progress line is not asserted here; the job's states are covered by the integration tests.
  await expect(stems.locator('.status')).toContainText('4 stems of “Anthem” are loaded as sources', { timeout: 15_000 });
  await expect(stems.locator('.status')).toContainText('Frame n of a stem is frame n of the source. Added together, the stems give back what the model was given, sample for sample.');
  await expect(stems.getByRole('button', { name: 'Separate into stems' })).toBeEnabled();
  for (const name of ['vocals', 'drums', 'bass', 'other']) await expect(page.locator('.recent li', { hasText: `Anthem (${name})` }).first()).toBeVisible();

  // A stem opens like any source, and says what it is.
  await stems.getByRole('button', { name: 'Open the stem Anthem (drums)' }).click();
  await expect(page.getByRole('heading', { name: 'Anthem (drums)' })).toBeVisible();
  await expect(page.locator('.editor')).toContainText('the drums stem of “Anthem”, estimated by the model htdemucs');
  await expect(page.locator('.editor')).toContainText('132,300 frames');
  await page.getByRole('button', { name: 'Add selection to mix' }).click();
  await expect(page.locator('.panel.mix .facts')).toContainText('1 clip · 44,100 Hz, stereo');

  // The other choice: vocals and the rest.
  await stems.getByLabel('What to separate into').selectOption('vocals');
  await stems.getByRole('button', { name: 'Separate into stems' }).click();
  await expect(stems.locator('.status')).toContainText('2 stems of “Anthem (drums)” are loaded as sources', { timeout: 15_000 });
  await expect(page.locator('.recent li', { hasText: 'Anthem (drums) (no vocals)' }).first()).toBeVisible();
  expect(errors).toEqual([]);
});
