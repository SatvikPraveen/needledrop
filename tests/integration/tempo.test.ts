/** Tempo: what the estimate finds in a file with known beats, and the grid kept with a source. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SourceInfo, TempoResult } from '../../shared/protocol.ts';
import { startApp } from '../../server/http.ts';
import path from 'node:path';
import { clickWav, signalWav, startRig, upload, type Rig } from './helpers.ts';

const RATE = 44100;
const FIRST = 9000;
let rig: Rig;
let clicks: SourceInfo;
let plain: SourceInfo;

beforeAll(async () => {
  rig = await startRig(['https://pages.example']);
  clicks = await upload(rig, 'clicks.wav', clickWav(RATE, 40, 126, FIRST));
  plain = await upload(rig, 'plain.wav', signalWav(RATE * 2, RATE, 2, 16));
});
afterAll(async () => {
  await rig.close();
});

const send = (method: string, url: string, body: unknown, origin = rig.origin) => fetch(`${rig.origin}${url}`, { method, headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('estimating a tempo', () => {
  it('finds the tempo and the beats of a click track', async () => {
    const res = await send('POST', `/api/sources/${clicks.id}/tempo`, {});
    expect(res.status).toBe(200);
    const found = (await res.json()) as TempoResult;
    expect(found).toMatchObject({ start: 0, end: clicks.frames });
    expect(Math.abs(found.estimate!.bpm - 126)).toBeLessThan(0.03);
    expect(found.estimate!.confidence).toBeGreaterThan(0.5);
    // The first beat at or after the start, within 6 ms of the first click.
    expect(Math.abs(found.estimate!.anchor - FIRST)).toBeLessThan(RATE * 0.006);
  });

  it('answers for the stretch asked about: the first beat at or after its start', async () => {
    const start = RATE * 10;
    const found = (await (await send('POST', `/api/sources/${clicks.id}/tempo`, { start, end: RATE * 30 })).json()) as TempoResult;
    expect(found).toMatchObject({ start, end: RATE * 30 });
    const beat = (RATE * 60) / 126;
    const nextClick = FIRST + Math.ceil((start - FIRST) / beat) * beat;
    expect(found.estimate!.anchor).toBeGreaterThanOrEqual(start);
    const off = Math.abs(found.estimate!.anchor - nextClick);
    // The estimate may land a few milliseconds before the click nearest the start, which puts its first beat one beat on.
    expect(Math.min(off, Math.abs(off - beat))).toBeLessThan(RATE * 0.006);
    expect(Math.abs(found.estimate!.bpm - 126)).toBeLessThan(0.1);
  });

  it('says so when there is no steady beat or too little to tell', async () => {
    expect(((await (await send('POST', `/api/sources/${plain.id}/tempo`, {})).json()) as TempoResult).estimate).toBeNull();
    expect(((await (await send('POST', `/api/sources/${clicks.id}/tempo`, { start: 0, end: RATE })).json()) as TempoResult).estimate).toBeNull();
  });

  it('refuses a range outside the source and a call from another site', async () => {
    expect((await send('POST', `/api/sources/${clicks.id}/tempo`, { start: 5, end: 5 })).status).toBe(400);
    expect((await send('POST', `/api/sources/${clicks.id}/tempo`, { start: 0, end: clicks.frames + 1 })).status).toBe(400);
    expect((await send('POST', `/api/sources/${clicks.id}/tempo`, {}, 'https://elsewhere.example')).status).toBe(403);
    expect((await send('POST', `/api/sources/${clicks.id}/tempo`, {}, 'https://pages.example')).status).toBe(200);
  });
});

describe('the grid kept with a source', () => {
  it('starts empty, is checked, kept, and removed', async () => {
    expect(clicks.grid).toBeNull();
    const kept = await send('PUT', `/api/sources/${clicks.id}/grid`, { bpm: 126, anchor: FIRST });
    expect(kept.status).toBe(200);
    expect(((await kept.json()) as SourceInfo).grid).toEqual({ bpm: 126, anchor: FIRST, beatsPerBar: 4 });
    expect(((await (await fetch(`${rig.origin}/api/sources/${clicks.id}`)).json()) as SourceInfo).grid).toEqual({ bpm: 126, anchor: FIRST, beatsPerBar: 4 });

    for (const [bad, why] of [
      [{ bpm: 29, anchor: 0 }, 'The tempo must be between 30 and 300 beats per minute.'],
      [{ bpm: 120, anchor: clicks.frames + 1 }, 'The first beat must be a frame of the source.'],
      [{ bpm: 120, anchor: 1.5 }, 'The first beat must be a frame of the source.'],
      [{ bpm: 120, anchor: 0, beatsPerBar: 17 }, 'A bar has between 1 and 16 beats.'],
    ] as const) {
      const res = await send('PUT', `/api/sources/${clicks.id}/grid`, bad);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe(why);
    }
    expect((await send('PUT', `/api/sources/${clicks.id}/grid`, { bpm: 100, anchor: 0 }, 'https://elsewhere.example')).status).toBe(403);
    expect(((await (await fetch(`${rig.origin}/api/sources/${clicks.id}`)).json()) as SourceInfo).grid).toEqual({ bpm: 126, anchor: FIRST, beatsPerBar: 4 });

    const gone = await send('PUT', `/api/sources/${clicks.id}/grid`, null);
    expect(((await gone.json()) as SourceInfo).grid).toBeNull();
  });

  it('is still there when the server starts again', async () => {
    const own = await startRig();
    const dataDir = path.join(own.tmp, 'data');
    try {
      const src = await upload(own, 'a.wav', signalWav(RATE, RATE, 1, 16));
      const put = await fetch(`${own.origin}/api/sources/${src.id}/grid`, { method: 'PUT', headers: { origin: own.origin, 'content-type': 'application/json' }, body: JSON.stringify({ bpm: 98.5, anchor: 1234, beatsPerBar: 3 }) });
      expect(put.status).toBe(200);
      await own.app.close();
      const again = await startApp({ dataDir, tools: own.tools, limits: { maxSourceSeconds: 600, maxMediaBytes: 1 << 28 }, port: 0, distDir: null, version: 'test' });
      try {
        const list = (await (await fetch(`${again.url}/api/sources`)).json()) as SourceInfo[];
        expect(list.find((s) => s.id === src.id)!.grid).toEqual({ bpm: 98.5, anchor: 1234, beatsPerBar: 3 });
      } finally {
        await again.close();
      }
    } finally {
      await own.close().catch(() => {});
    }
  });
});
