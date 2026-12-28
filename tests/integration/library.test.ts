/** Saved ranges of a source and mixes saved under a name. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MixDoc, SavedMix } from '../../shared/mix.ts';
import { cleanName, type SourceInfo } from '../../shared/protocol.ts';
import { startApp } from '../../server/http.ts';
import path from 'node:path';
import { signalWav, startRig, upload, type Rig } from './helpers.ts';

const RATE = 44100;
let rig: Rig;
let a: SourceInfo;
let b: SourceInfo;

beforeAll(async () => {
  rig = await startRig(['https://pages.example']);
  a = await upload(rig, 'a.wav', signalWav(RATE * 2, RATE, 2, 16));
  b = await upload(rig, 'b.wav', signalWav(RATE, RATE, 1, 16));
});
afterAll(async () => {
  await rig.close();
});

const send = (method: string, url: string, body?: unknown, origin = rig.origin) =>
  fetch(`${rig.origin}${url}`, { method, headers: { origin, 'content-type': 'application/json' }, body: body === undefined ? null : JSON.stringify(body) });
const clip = (source: SourceInfo, id: string, at = 0) => ({ id, sourceId: source.id, start: 0, end: 1000, at });
const mix = (clips: unknown[], more: Partial<MixDoc> = {}) => ({ sampleRate: RATE, clips, ...more });

describe('names', () => {
  it('are trimmed, with white space runs as one space, and limited to 80 characters', () => {
    expect(cleanName('  Chorus   hook\n')).toBe('Chorus hook');
    expect(cleanName('   ')).toBeNull();
    expect(cleanName('x'.repeat(80))).toHaveLength(80);
    expect(cleanName('x'.repeat(81))).toBeNull();
    expect(cleanName(5)).toBeNull();
  });
});

describe('saved ranges', () => {
  it('are kept with the source as a whole list, cleaned and checked', async () => {
    expect(a.ranges).toEqual([]);
    const res = await send('PUT', `/api/sources/${a.id}/ranges`, [
      { id: 'r1', name: '  Intro  riff ', start: 0, end: 44100, extra: true },
      { id: 'r2', name: 'Hook', start: 50000, end: 88200 },
    ]);
    expect(res.status).toBe(200);
    const want = [
      { id: 'r1', name: 'Intro riff', start: 0, end: 44100 },
      { id: 'r2', name: 'Hook', start: 50000, end: 88200 },
    ];
    expect(((await res.json()) as SourceInfo).ranges).toEqual(want);
    expect(((await (await fetch(`${rig.origin}/api/sources/${a.id}`)).json()) as SourceInfo).ranges).toEqual(want);

    for (const [bad, why] of [
      [{ nope: 1 }, 'The saved ranges must be a list.'],
      [[{ id: 'r1', name: 'x', start: 0, end: 5 }, { id: 'r1', name: 'y', start: 0, end: 5 }], 'Each saved range needs its own short id.'],
      [[{ id: 'r1', name: ' ', start: 0, end: 5 }], 'A saved range needs a name of 1 to 80 characters.'],
      [[{ id: 'r1', name: 'Too far', start: 0, end: 88201 }], '“Too far” must satisfy 0 <= start < end <= 88200 (in frames).'],
      [[{ id: 'r1', name: 'Backwards', start: 9, end: 9 }], '“Backwards” must satisfy 0 <= start < end <= 88200 (in frames).'],
      [Array.from({ length: 201 }, (_, i) => ({ id: `r${i}`, name: 'x', start: 0, end: 1 })), 'A source keeps at most 200 saved ranges.'],
    ] as const) {
      const r = await send('PUT', `/api/sources/${a.id}/ranges`, bad);
      expect(r.status).toBe(400);
      expect(((await r.json()) as { error: string }).error).toBe(why);
    }
    expect((await send('PUT', `/api/sources/${a.id}/ranges`, [], 'https://elsewhere.example')).status).toBe(403);
    // Nothing above changed what is kept.
    expect(((await (await fetch(`${rig.origin}/api/sources/${a.id}`)).json()) as SourceInfo).ranges).toEqual(want);
  });
});

describe('mixes saved under a name', () => {
  it('are listed by name, replaced under the same name, loaded as the working mix, and deleted', async () => {
    expect(await (await fetch(`${rig.origin}/api/mix/saved`)).json()).toEqual([]);
    const first = await send('POST', '/api/mix/saved', { name: ' Night  drive ', mix: mix([clip(a, 'c1'), clip(b, 'c2', 500)], { bpm: 120 }) });
    expect(first.status).toBe(201);
    const one = (await first.json()) as SavedMix;
    expect(one).toMatchObject({ name: 'Night drive', clips: 2 });
    await send('POST', '/api/mix/saved', { name: 'Alpha', mix: mix([clip(a, 'c1')]) });
    // The same name in other letter case replaces the first, under the same id.
    const again = (await (await send('POST', '/api/mix/saved', { name: 'night drive', mix: mix([clip(a, 'c9', 77)], { masterGainDb: -2 }) })).json()) as SavedMix;
    expect(again.id).toBe(one.id);
    const list = (await (await fetch(`${rig.origin}/api/mix/saved`)).json()) as SavedMix[];
    expect(list.map((s) => [s.name, s.clips])).toEqual([['Alpha', 1], ['night drive', 1]]);

    // Loading makes it the working mix; saving it did not.
    expect(((await (await fetch(`${rig.origin}/api/mix`)).json()) as MixDoc).clips).toEqual([]);
    const loaded = (await (await send('POST', `/api/mix/saved/${one.id}/load`)).json()) as { mix: MixDoc; name: string; dropped: number };
    expect(loaded).toMatchObject({ name: 'night drive', dropped: 0 });
    expect(loaded.mix).toMatchObject({ masterGainDb: -2, clips: [{ id: 'c9', at: 77, gainDb: 0, speed: 1 }] });
    expect(await (await fetch(`${rig.origin}/api/mix`)).json()).toEqual(loaded.mix);

    expect((await send('DELETE', `/api/mix/saved/${one.id}`)).status).toBe(200);
    expect((await send('DELETE', `/api/mix/saved/${one.id}`)).status).toBe(404);
    expect((await send('POST', `/api/mix/saved/${one.id}/load`)).status).toBe(404);
    expect((await send('POST', '/api/mix/saved/nothex/load')).status).toBe(404);
    await send('PUT', '/api/mix', mix([]));
  });

  it('refuses an empty mix, a missing name and a call from another site', async () => {
    for (const [body, why] of [
      [{ name: 'x', mix: mix([]) }, 'The mix is empty: there is nothing to save.'],
      [{ name: '  ', mix: mix([clip(a, 'c1')]) }, 'A saved mix needs a name of 1 to 80 characters.'],
      [{ name: 'x', mix: mix([{ ...clip(a, 'c1'), end: 999999 }]) }, '“a” must satisfy'],
    ] as const) {
      const r = await send('POST', '/api/mix/saved', body);
      expect(r.status).toBe(400);
      expect(((await r.json()) as { error: string }).error).toContain(why === '“a” must satisfy' ? 'must satisfy 0 <= start < end' : why);
    }
    expect((await send('POST', '/api/mix/saved', { name: 'x', mix: mix([clip(a, 'c1')]) }, 'https://elsewhere.example')).status).toBe(403);
    expect((await send('POST', '/api/mix/saved', { name: 'Hosted', mix: mix([clip(a, 'c1')]) }, 'https://pages.example')).status).toBe(201);
  });

  it('survive a restart, and load without the clips of a source that is gone', async () => {
    const own = await startRig();
    const dataDir = path.join(own.tmp, 'data');
    try {
      const x = await upload(own, 'x.wav', signalWav(2000, RATE, 2, 16));
      const y = await upload(own, 'y.wav', signalWav(2000, 48000, 1, 16));
      const post = (origin: string, url: string, body?: unknown) => fetch(`${origin}${url}`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: body === undefined ? null : JSON.stringify(body) });
      // The mix's rate comes from y; x is resampled to it.
      const saved = (await (await post(own.origin, '/api/mix/saved', { name: 'Both', mix: { sampleRate: 48000, clips: [clip(y, 'c1'), clip(x, 'c2', 300)], ranges: 1 } })).json()) as SavedMix;
      await fetch(`${own.origin}/api/sources/${y.id}`, { method: 'DELETE', headers: { origin: own.origin } });
      await own.app.close();
      const again = await startApp({ dataDir, tools: own.tools, limits: { maxSourceSeconds: 600, maxMediaBytes: 1 << 28 }, port: 0, distDir: null, version: 'test' });
      try {
        expect(((await (await fetch(`${again.url}/api/mix/saved`)).json()) as SavedMix[]).map((s) => [s.name, s.clips])).toEqual([['Both', 2]]);
        const loaded = (await (await post(again.url, `/api/mix/saved/${saved.id}/load`)).json()) as { mix: MixDoc; dropped: number };
        // y is gone: its clip is left out, and the mix takes the rate of the clip that is left.
        expect(loaded.dropped).toBe(1);
        expect(loaded.mix).toMatchObject({ sampleRate: RATE, clips: [{ id: 'c2', sourceId: x.id, at: 300 }] });
      } finally {
        await again.close();
      }
    } finally {
      await own.close().catch(() => {});
    }
  });
});
