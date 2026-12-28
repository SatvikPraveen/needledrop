/** Separating a source into stems. The model is stood in for by tests/tools/fake-demucs.mjs; one test runs the real Demucs when it is installed. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { SourceInfo, StemJob } from '../../shared/protocol.ts';
import { startApp, type App } from '../../server/http.ts';
import { floatWavHeader, residualDb, stemProgress } from '../../server/stems.ts';
import { locateTools, type Tools } from '../../server/tools.ts';
import { signalWav, upload as rigUpload, type Rig } from './helpers.ts';

const FAKE = fileURLToPath(new URL('../tools/fake-demucs.mjs', import.meta.url));
let tools: Tools;
let tmp: string;
let app: App;
let real: string | null;

const start = async (demucs: string | null) => {
  app = await startApp({ dataDir: path.join(tmp, `data-${Math.random().toString(36).slice(2)}`), tools: { ...tools, demucs }, limits: { maxSourceSeconds: 1200, maxMediaBytes: 1 << 29 }, port: 0, distDir: null, version: 'test' });
};
const send = (method: string, url: string, body?: unknown, origin = app.url) => fetch(`${app.url}${url}`, { method, headers: { origin, 'content-type': 'application/json' }, body: body === undefined ? null : JSON.stringify(body) });
const upload = (name: string, wav: Buffer): Promise<SourceInfo> => rigUpload({ origin: app.url } as Rig, name, wav);
const finish = async (job: StemJob, seen: StemJob['state'][] = []): Promise<StemJob> => {
  for (;;) {
    seen.push(job.state);
    if (job.state === 'done' || job.state === 'error') return job;
    await new Promise((r) => setTimeout(r, 20));
    job = (await (await fetch(`${app.url}/api/stems/${job.id}`)).json()) as StemJob;
  }
};
const pcm = async (id: string, from: number, frames: number, channels: number) => {
  const buf = Buffer.from(await (await fetch(`${app.url}/api/sources/${id}/pcm?start=${from}&end=${from + frames}`)).arrayBuffer());
  return new Float32Array(buf.buffer, buf.byteOffset, frames * channels);
};

beforeAll(async () => {
  tools = await locateTools();
  real = tools.demucs;
  tmp = await mkdtemp(path.join(os.tmpdir(), 'needledrop-stems-'));
});
afterEach(async () => {
  delete process.env['FAKE_DEMUCS'];
  await app?.close();
});
afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe('helpers', () => {
  it('reads the progress of the model from its output', () => {
    expect(stemProgress(' 67%|████████████████████████████████████████                    | 11.7/17.549999999999997 [00:03<00:01,  4.29seconds/s]')).toBe(0.67);
    expect(stemProgress('100%|#####| 5.85/5.85 [00:00<00:00,  6.01seconds/s]')).toBe(1);
    expect(stemProgress('  0%|          | 0.0/10.0')).toBe(0);
    expect(stemProgress('Separating track in.wav')).toBeNull();
    expect(stemProgress('300%|')).toBeNull();
  });

  it('writes a float WAV header ffprobe agrees with, and measures what is left when parts are added up', async () => {
    const a = new Float32Array([0.5, -0.25, 0.125, 1]);
    const file = (name: string, v: Float32Array) => writeFile(path.join(tmp, name), Buffer.from(v.buffer, v.byteOffset, v.byteLength)).then(() => path.join(tmp, name));
    const whole = await file('whole.f32', a);
    const half = await file('half.f32', a.map((x) => x / 2));
    const tenth = await file('tenth.f32', a.map((x) => x * 0.4));
    expect(await residualDb(whole, [half, half])).toBe(-Infinity);
    // 0.5 + 0.4 leaves a tenth of the signal: -20 dB.
    expect(await residualDb(whole, [half, tenth])).toBeCloseTo(-20, 4);
    expect(await residualDb(await file('zero.f32', new Float32Array(4)), [half])).toBeNull();
    const h = floatWavHeader(16, 44100, 2);
    expect(h).toHaveLength(44);
    await writeFile(path.join(tmp, 'h.wav'), Buffer.concat([h, Buffer.from(a.buffer)]));
    expect(h.readUInt32LE(4)).toBe(36 + 16);
    expect((await readFile(path.join(tmp, 'h.wav'))).length).toBe(60);
  });
});

describe('separation', () => {
  it('is refused, with how to install it, when Demucs is missing', async () => {
    await start(null);
    expect(((await (await fetch(`${app.url}/api/health`)).json()) as { demucs: boolean }).demucs).toBe(false);
    const src = await upload('a.wav', signalWav(4410, 44100, 2, 16));
    const res = await send('POST', `/api/sources/${src.id}/stems`, {});
    expect(res.status).toBe(501);
    expect(((await res.json()) as { error: string }).error).toBe('Demucs is not installed, so sources cannot be separated. Install it with: uv tool install demucs --with numpy --with soundfile');
  });

  it('loads four stems of a 44.1 kHz stereo source as sources, frame for frame, with the grid, and measures their sum', async () => {
    await start(FAKE);
    expect(((await (await fetch(`${app.url}/api/health`)).json()) as { demucs: boolean }).demucs).toBe(true);
    const src = await upload('Song.wav', signalWav(44100, 44100, 2, 16));
    await send('PUT', `/api/sources/${src.id}/grid`, { bpm: 120, anchor: 1000, beatsPerBar: 4 });
    expect((await send('POST', `/api/sources/${src.id}/stems`, { choice: 'drums' })).status).toBe(400);
    expect((await send('POST', `/api/sources/${src.id}/stems`, {}, 'https://elsewhere.example')).status).toBe(403);
    const res = await send('POST', `/api/sources/${src.id}/stems`, { choice: 'all' });
    expect(res.status).toBe(202);
    const first = (await res.json()) as StemJob;
    expect(first).toMatchObject({ sourceId: src.id, choice: 'all', converted: false, sources: [] });
    // Only one at a time.
    expect((await send('POST', `/api/sources/${src.id}/stems`, {})).status).toBe(409);
    const seen: StemJob['state'][] = [];
    const job = await finish(first, seen);
    expect(job.error).toBeNull();
    expect(seen).toContain('separating');
    expect(job.sources.map((s) => s.title)).toEqual(['Song (vocals)', 'Song (drums)', 'Song (bass)', 'Song (other)']);
    // Halves, quarters and eighths of a float are exact, so these parts add up exactly.
    expect(job).toMatchObject({ residualDb: null, sumExact: true });
    expect(job.seconds).toBeGreaterThan(0);
    const want = await pcm(src.id, 20000, 64, 2);
    for (const [i, share] of [0.5, 0.25, 0.125, 0.125].entries()) {
      const s = job.sources[i]!;
      expect(s).toMatchObject({ state: 'ready', frames: 44100, media: { sampleRate: 44100, channels: 2, lossless: true }, grid: { bpm: 120, anchor: 1000, beatsPerBar: 4 }, origin: { kind: 'stem', of: 'Song', model: 'htdemucs' } });
      expect(Array.from(await pcm(s.id, 20000, 64, 2))).toEqual(Array.from(want, (x) => x * share));
    }
    // They are sources like any other: listed, and usable in a mix.
    const all = (await (await fetch(`${app.url}/api/sources`)).json()) as SourceInfo[];
    expect(all).toHaveLength(5);
    const mixed = await send('PUT', '/api/mix', { sampleRate: 44100, clips: job.sources.map((s, i) => ({ id: `c${i}`, sourceId: s.id, start: 0, end: 44100, at: 0 })) });
    expect(mixed.status).toBe(200);
    // A finished job makes room for the next.
    const two = await finish((await (await send('POST', `/api/sources/${src.id}/stems`, { choice: 'vocals' })).json()) as StemJob);
    expect(two.sources.map((s) => s.title)).toEqual(['Song (vocals)', 'Song (no vocals)']);
    expect(two.sumExact).toBe(true);
  });

  it('converts a mono 48 kHz source for the model, says so, and moves the grid to the stems’ rate', async () => {
    await start(FAKE);
    const src = await upload('Mono.wav', signalWav(48000, 48000, 1, 16));
    await send('PUT', `/api/sources/${src.id}/grid`, { bpm: 90, anchor: 24000, beatsPerBar: 3 });
    const job = await finish((await (await send('POST', `/api/sources/${src.id}/stems`, { choice: 'vocals' })).json()) as StemJob);
    expect(job).toMatchObject({ state: 'done', converted: true, sumExact: true });
    for (const s of job.sources) expect(s).toMatchObject({ frames: 44100, media: { sampleRate: 44100, channels: 2 }, grid: { bpm: 90, anchor: 22050, beatsPerBar: 3 } });
  });

  it('reports a failure of the model, a stem of the wrong length, and a cancellation, leaving no sources behind', async () => {
    await start(FAKE);
    const src = await upload('a.wav', signalWav(8820, 44100, 2, 16));
    const count = async () => ((await (await fetch(`${app.url}/api/sources`)).json()) as SourceInfo[]).length;

    process.env['FAKE_DEMUCS'] = 'fail';
    const failed = await finish((await (await send('POST', `/api/sources/${src.id}/stems`, {})).json()) as StemJob);
    expect(failed).toMatchObject({ state: 'error', error: 'Demucs stopped: RuntimeError: the model could not be loaded', sources: [] });

    process.env['FAKE_DEMUCS'] = 'short';
    const short = await finish((await (await send('POST', `/api/sources/${src.id}/stems`, {})).json()) as StemJob);
    expect(short).toMatchObject({ state: 'error', error: 'The vocals stem came back as 8819 frames at 44100 Hz; 8820 at 44100 Hz were given.', sources: [] });
    expect(await count()).toBe(1);

    process.env['FAKE_DEMUCS'] = 'slow';
    const slow = (await (await send('POST', `/api/sources/${src.id}/stems`, {})).json()) as StemJob;
    await new Promise((r) => setTimeout(r, 300));
    expect(((await (await fetch(`${app.url}/api/stems/${slow.id}`)).json()) as StemJob).state).toBe('separating');
    expect((await send('DELETE', `/api/stems/${slow.id}`)).status).toBe(200);
    expect((await fetch(`${app.url}/api/stems/${slow.id}`)).status).toBe(404);
    expect(await count()).toBe(1);
    // And the next one can start.
    delete process.env['FAKE_DEMUCS'];
    expect((await finish((await (await send('POST', `/api/sources/${src.id}/stems`, {})).json()) as StemJob)).state).toBe('done');
  });

  it('refuses a source longer than 15 minutes', async () => {
    await start(FAKE);
    const src = await upload('long.wav', signalWav(8000 * 901, 8000, 1, 16));
    const res = await send('POST', `/api/sources/${src.id}/stems`, {});
    expect(res.status).toBe(413);
    expect(((await res.json()) as { error: string }).error).toBe('A source can be separated up to 15 minutes long; this one is 15 minutes.');
  });
});

describe('the real Demucs', () => {
  it('separates a short signal into four stems of its exact length that add back up closely', async (ctx) => {
    if (!real || process.env['NEEDLEDROP_REAL_DEMUCS'] !== '1') return ctx.skip();
    await start(real);
    const src = await upload('real.wav', signalWav(44100 * 6, 44100, 2, 16));
    const job = await finish((await (await send('POST', `/api/sources/${src.id}/stems`, {})).json()) as StemJob);
    expect(job.error).toBeNull();
    expect(job.sources).toHaveLength(4);
    for (const s of job.sources) expect(s.frames).toBe(44100 * 6);
    expect(job.sumExact).toBe(false);
    // The test signal is full-band and nothing like music: the model leaves about -20 dB (measured).
    expect(job.residualDb).toBeLessThan(-10);
  }, 300_000);
});
