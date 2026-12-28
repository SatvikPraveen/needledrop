/** Mixing: what is summed, where it lands, and that the written file holds it. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dbToGain, fadeAt, PROTECT_PEAK, type MixClip, type MixDoc, type MixExportResult, type MixRender } from '../../shared/mix.ts';
import type { SourceInfo } from '../../shared/protocol.ts';
import { KEPT_MIX_EXPORTS } from '../../server/mix.ts';
import { timingBound } from '../../server/stretch.ts';
import { readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { startApp } from '../../server/http.ts';
import { clickWav, decodeWith, exportOf, pcm, signal, signalWav, startRig, upload, wavData, wavFile, type Rig } from './helpers.ts';

const HOSTED_PAGE = 'https://pages.example';
const RATE = 44100;

let rig: Rig;
let stereo: SourceInfo;
let mono: SourceInfo;
let other: SourceInfo;
let loud: SourceInfo;

/** A 48 kHz mono file, silent except for one full-scale sample at frame 24000 (0.5 s). */
function impulseWav(): Buffer {
  const data = Buffer.alloc(48000 * 2);
  data.writeInt16LE(32767, 24000 * 2);
  return wavFile(data, 48000, 1, 16);
}

/** A stereo file holding the same value, 0.75 of full scale, in every sample. */
function constantWav(frames: number): Buffer {
  const data = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames * 2; i++) data.writeInt16LE(24576, i * 2);
  return wavFile(data, RATE, 2, 16);
}

beforeAll(async () => {
  rig = await startRig([HOSTED_PAGE]);
  stereo = await upload(rig, 'stereo.wav', signalWav(RATE * 2, RATE, 2, 16));
  mono = await upload(rig, 'mono.wav', signalWav(RATE, RATE, 1, 16));
  other = await upload(rig, 'impulse.wav', impulseWav());
  loud = await upload(rig, 'loud.wav', constantWav(RATE));
});
afterAll(async () => {
  await rig.close();
});

let n = 0;
const pcmOf = (source: SourceInfo, start: number, end: number) => pcm(rig, source.id, start, end);
const clip = (source: SourceInfo, start: number, end: number, at: number, more: Partial<MixClip> = {}): MixClip => ({ id: `c${n++}`, sourceId: source.id, start, end, at, gainDb: 0, fadeInMs: 0, fadeOutMs: 0, pan: 0, reverse: false, speed: 1, pitch: 0, ...more });
const mix = (clips: MixClip[], more: Partial<MixDoc> = {}): MixDoc => ({ sampleRate: RATE, clips, masterGainDb: 0, avoidClipping: false, loudnessTarget: null, bpm: null, ...more });
const s16 = (frame: number, channel: number) => signal(frame, channel, 16) / 32768;

function send(method: string, path: string, body: unknown, origin = rig.origin): Promise<Response> {
  return fetch(`${rig.origin}${path}`, { method, headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

async function preview(doc: MixDoc): Promise<{ data: Float32Array; render: MixRender }> {
  const res = await send('POST', '/api/mix/preview', doc);
  if (res.status !== 200) throw new Error(`preview failed: ${res.status} ${await res.text()}`);
  return { data: new Float32Array(await res.arrayBuffer()), render: JSON.parse(res.headers.get('x-needledrop-render')!) as MixRender };
}

async function exportMix(doc: MixDoc, format: string, quality: string, name = 'mix'): Promise<{ result: MixExportResult; file: Buffer }> {
  const res = await send('POST', '/api/mix/exports', { mix: doc, format, quality, name });
  if (res.status !== 201) throw new Error(`export failed: ${res.status} ${await res.text()}`);
  const result = (await res.json()) as MixExportResult;
  const file = Buffer.from(await (await fetch(`${rig.origin}/api/mix/exports/${result.id}`)).arrayBuffer());
  return { result, file };
}

describe('what a mix holds', () => {
  it('one clip at 0 dB without fades is the cut itself, bit for bit', async () => {
    const { result, file } = await exportMix(mix([clip(stereo, 1000, 23050, 0)]), 'wav', '16');
    expect(result).toMatchObject({ sampleRate: RATE, channels: 2, frames: 22050, overSamples: 0, protectionGainDb: 0, filename: 'mix.wav' });
    expect(result.verification).toMatchObject({ inputFrames: 22050, decodedFrames: 22050, compared: { identical: true, maxAbsDiff: 0 } });
    const { fmt, data } = wavData(file);
    expect(fmt).toEqual({ format: 1, channels: 2, sampleRate: RATE, bits: 16 });
    expect(data.length).toBe(22050 * 4);
    let wrong = 0;
    for (let i = 0; i < 22050; i++) {
      if (data.readInt16LE(i * 4) !== signal(1000 + i, 0, 16) || data.readInt16LE(i * 4 + 2) !== signal(1000 + i, 1, 16)) wrong++;
    }
    expect(wrong).toBe(0);
  });

  it('clips land on the frame they are placed at, with silence between them', async () => {
    const { data, render } = await preview(mix([clip(stereo, 500, 600, 30), clip(stereo, 40000, 40050, 200)]));
    expect(render).toMatchObject({ frames: 250, channels: 2, sampleRate: RATE });
    expect(data.length).toBe(250 * 2);
    let wrong = 0;
    for (let f = 0; f < 250; f++) {
      for (let c = 0; c < 2; c++) {
        const want = f >= 30 && f < 130 ? s16(500 + f - 30, c) : f >= 200 ? s16(40000 + f - 200, c) : 0;
        if (data[f * 2 + c] !== Math.fround(want)) wrong++;
      }
    }
    expect(wrong).toBe(0);
  });

  it('where clips overlap, each sample is their sum with gains and fades, rounded once', async () => {
    // 10 ms fades are 441 frames; the second clip starts 300 frames in and is 6 dB down.
    const a = clip(stereo, 0, 1000, 0, { fadeInMs: 10, fadeOutMs: 10 });
    const b = clip(stereo, 5000, 6000, 300, { gainDb: -6, fadeInMs: 10 });
    const { data, render } = await preview(mix([a, b], { masterGainDb: -3 }));
    expect(render.frames).toBe(1300);
    expect(render.clips).toEqual([]);
    const master = dbToGain(-3);
    let wrong = 0;
    let peak = 0;
    for (let f = 0; f < 1300; f++) {
      for (let c = 0; c < 2; c++) {
        let want = 0;
        if (f < 1000) want += s16(f, c) * (1 * master * fadeAt(f, 1000, 441, 441));
        if (f >= 300) want += s16(5000 + f - 300, c) * (dbToGain(-6) * master * fadeAt(f - 300, 1000, 441, 0));
        if (data[f * 2 + c] !== Math.fround(want)) wrong++;
        peak = Math.max(peak, Math.abs(Math.fround(want)));
      }
    }
    expect(wrong).toBe(0);
    expect(render.peak).toBe(peak);
    expect(data[0]).toBe(0); // a fade-in starts from silence
  });

  it('a mono clip in a stereo mix sounds from both sides; a mix of mono clips stays mono', async () => {
    const both = await preview(mix([clip(stereo, 0, 100, 0), clip(mono, 200, 300, 0)]));
    expect(both.render.channels).toBe(2);
    for (let f = 0; f < 100; f++) {
      const m = signal(200 + f, 0, 16) / 32768;
      expect(both.data[f * 2]).toBe(Math.fround(s16(f, 0) + m));
      expect(both.data[f * 2 + 1]).toBe(Math.fround(s16(f, 1) + m));
    }
    const alone = await preview(mix([clip(mono, 200, 300, 0)]));
    expect(alone.render.channels).toBe(1);
    expect(alone.data.length).toBe(100);
    expect(alone.data[7]).toBe(Math.fround(signal(207, 0, 16) / 32768));
  });

  it('a clip at another sample rate is resampled to the nearest frame count and keeps its timing', async () => {
    // 0.9 s of the 48 kHz source, from 0.1 s: the impulse is 0.4 s into the clip. Placed 0.25 s into a 44.1 kHz mix.
    const doc = mix([clip(stereo, 0, 100, 0), clip(other, 4800, 48000, 11025)]);
    const { result, file } = await exportMix(doc, 'wav', 'f32');
    const report = result.clips[1]!;
    expect(report).toMatchObject({ sourceSampleRate: 48000, sourceChannels: 1, at: 11025, frames: 39690, title: 'impulse' });
    expect(Math.abs(report.resampledFrames! - 39690)).toBeLessThanOrEqual(1);
    expect(result.clips[0]!.resampledFrames).toBeNull();
    expect(result.frames).toBe(11025 + 39690);
    expect(result.verification.compared).toMatchObject({ identical: true });
    const floats = wavData(file).data;
    let at = 0;
    let top = 0;
    // Past the first clip, the highest sample is the impulse.
    for (let f = 100; f < result.frames; f++) {
      const v = Math.abs(floats.readFloatLE(f * 8));
      if (v > top) [top, at] = [v, f];
    }
    expect(at).toBe(11025 + 17640); // 0.25 s + 0.4 s at 44.1 kHz
    expect(top).toBeGreaterThan(0.5);
    // The same clip in a mix at its own rate is not resampled at all.
    const own = await preview(mix([clip(other, 4800, 48000, 0)], { sampleRate: 48000 }));
    expect(own.render).toMatchObject({ sampleRate: 48000, frames: 43200, channels: 1 });
    expect(own.data[19200]).toBe(Math.fround(32767 / 32768));
  });
});

describe('pan and reverse', () => {
  it('a reversed clip holds the same samples from last to first, bit for bit', async () => {
    // Longer than one block of the renderer, and not starting at frame 0 of the mix.
    const { data, render } = await preview(mix([clip(stereo, 100, 70100, 10, { reverse: true })]));
    expect(render).toMatchObject({ frames: 70010, channels: 2 });
    let wrong = 0;
    for (let f = 0; f < 70010; f++) {
      for (let c = 0; c < 2; c++) {
        const want = f < 10 ? 0 : s16(70099 - (f - 10), c);
        if (data[f * 2 + c] !== Math.fround(want)) wrong++;
      }
    }
    expect(wrong).toBe(0);
  });

  it('fades follow the mix, not the source: a reversed clip still fades in at its start', async () => {
    const { data } = await preview(mix([clip(stereo, 0, 1000, 0, { reverse: true, fadeInMs: 10 })]));
    let wrong = 0;
    for (let f = 0; f < 1000; f++) {
      if (data[f * 2] !== Math.fround(s16(999 - f, 0) * fadeAt(f, 1000, 441, 0))) wrong++;
    }
    expect(wrong).toBe(0);
    expect(data[0]).toBe(0);
  });

  it('pan lowers one side in a straight line and leaves the other exactly as it was', async () => {
    const { data } = await preview(mix([clip(stereo, 0, 500, 0, { pan: 50 }), clip(stereo, 0, 500, 500, { pan: -100 })]));
    let wrong = 0;
    for (let f = 0; f < 500; f++) {
      if (data[f * 2] !== Math.fround(s16(f, 0) * 0.5) || data[f * 2 + 1] !== Math.fround(s16(f, 1))) wrong++;
      if (data[(500 + f) * 2] !== Math.fround(s16(f, 0)) || data[(500 + f) * 2 + 1] !== 0) wrong++;
    }
    expect(wrong).toBe(0);
  });

  it('a panned mono clip makes the mix stereo', async () => {
    const { data, render } = await preview(mix([clip(mono, 0, 300, 0, { pan: -25 })]));
    expect(render).toMatchObject({ channels: 2, frames: 300 });
    let wrong = 0;
    for (let f = 0; f < 300; f++) {
      if (data[f * 2] !== Math.fround(s16(f, 0)) || data[f * 2 + 1] !== Math.fround(s16(f, 0) * 0.75)) wrong++;
    }
    expect(wrong).toBe(0);
  });

  it('a resampled clip is reversed after resampling and keeps its timing', async () => {
    // 0.75 s of the 48 kHz file with its click 0.5 s in: reversed, the click is 0.25 s in.
    // One frame of a 44.1 kHz source at the very end gives the mix its rate without adding length.
    const { data, render } = await preview(mix([clip(other, 0, 36000, 0, { reverse: true }), clip(mono, 0, 1, 33074)]));
    expect(render.frames).toBe(33075);
    let at = 0;
    for (let f = 0; f < 33000; f++) if (Math.abs(data[f]!) > Math.abs(data[at]!)) at = f;
    expect(Math.abs(at - ((36000 - 1 - 24000) * RATE) / 48000)).toBeLessThanOrEqual(1.5);
  });

  it('are 0 and off when a saved mix does not name them, and are refused when they make no sense', async () => {
    const { pan: _p, reverse: _r, ...old } = clip(stereo, 0, 100, 0);
    const saved = await send('PUT', '/api/mix', mix([old as MixClip]));
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as MixDoc).clips[0]).toMatchObject({ pan: 0, reverse: false });
    expect((await send('POST', '/api/mix/preview', mix([clip(stereo, 0, 100, 0, { pan: 101 })]))).status).toBe(400);
    expect((await send('POST', '/api/mix/preview', mix([clip(stereo, 0, 100, 0, { reverse: 'yes' as unknown as boolean })]))).status).toBe(400);
    await send('PUT', '/api/mix', mix([]));
  });
});

/** Upward zero crossings per second over the middle of one channel of interleaved samples. */
function frequencyOf(data: Float32Array, channels: number, rate: number): number {
  const frames = data.length / channels;
  const lo = Math.floor(frames * 0.1);
  const hi = Math.floor(frames * 0.9);
  let count = 0;
  for (let i = lo + 1; i < hi; i++) if (data[(i - 1) * channels]! <= 0 && data[i * channels]! > 0) count++;
  return (count * rate) / (hi - lo);
}

/** A mix as a 32-bit float file: its samples, and the full report with what became of each clip (a preview's header leaves the clips out). */
async function rendered(doc: MixDoc): Promise<{ data: Float32Array; render: MixExportResult }> {
  const { result, file } = await exportMix(doc, 'wav', 'f32');
  const bytes = wavData(file).data;
  const data = new Float32Array(bytes.length / 4);
  for (let i = 0; i < data.length; i++) data[i] = bytes.readFloatLE(i * 4);
  return { data, render: result };
}

describe('speed and pitch', () => {
  let tone: SourceInfo;
  let ticks: SourceInfo;
  const FIRST = 5000;
  const BEAT = 17640; // 150 BPM at 44.1 kHz
  beforeAll(async () => {
    tone = await upload(rig, 'tone.wav', sineWav(4, -12));
    ticks = await upload(rig, 'ticks.wav', clickWav(RATE, 6, 150, FIRST));
  });

  it('a faster clip is shorter by exactly the ratio, keeps its pitch, and says how it was made', async () => {
    const { data, render } = await rendered(mix([clip(tone, 0, RATE * 4, 0, { speed: 1.25 })]));
    expect(render.frames).toBe(Math.round((RATE * 4) / 1.25));
    expect(render.clips[0]).toMatchObject({ speed: 1.25, pitch: 0, stretchedBy: 1.25, resampledFrames: null, frames: 141120 });
    expect(Math.abs(frequencyOf(data, 2, RATE) - 997)).toBeLessThan(2);
    expect(Math.abs(20 * Math.log10(render.peak) + 12)).toBeLessThan(1);
  });

  it('a slower clip is longer, and its sounds are where the speed puts them', async () => {
    const speed = 0.8;
    const { data, render } = await preview(mix([clip(ticks, 0, RATE * 6, 0, { speed })]));
    expect(render.frames).toBe(Math.round((RATE * 6) / speed));
    let worst = 0;
    for (let at = FIRST; at < RATE * 6 - 2000; at += BEAT) {
      const want = at / speed;
      let peak = Math.floor(want - 3000);
      for (let i = peak; i < want + 3000 && i < render.frames; i++) if (Math.abs(data[i]!) > Math.abs(data[peak]!)) peak = i;
      expect(Math.abs(data[peak]!)).toBeGreaterThan(0.15);
      worst = Math.max(worst, Math.abs(peak - want));
    }
    expect(worst).toBeLessThanOrEqual(timingBound(RATE, speed) + 8);
  });

  it('a pitch shift keeps the length and moves the pitch: an octave up doubles the frequency', async () => {
    const { data, render } = await rendered(mix([clip(tone, 0, RATE * 4, 0, { pitch: 12 })]));
    expect(render.frames).toBe(RATE * 4);
    // Read at twice the rate and resampled, the clip was half as long; the stretch brought the length back.
    expect(render.clips[0]).toMatchObject({ pitch: 12, speed: 1, stretchedBy: 0.5 });
    expect(Math.abs(render.clips[0]!.resampledFrames! - RATE * 2)).toBeLessThanOrEqual(2);
    expect(Math.abs(frequencyOf(data, 2, RATE) - 1994)).toBeLessThan(4);
    const down = await preview(mix([clip(tone, 0, RATE * 4, 0, { pitch: -7 })]));
    expect(down.render.frames).toBe(RATE * 4);
    expect(Math.abs(frequencyOf(down.data, 2, RATE) - 997 * 2 ** (-7 / 12))).toBeLessThan(2);
  });

  it('speed and pitch that go together, like a record played faster, need no stretching', async () => {
    const { data, render } = await rendered(mix([clip(tone, 0, RATE * 4, 0, { pitch: 12, speed: 2 })]));
    expect(render.frames).toBe(RATE * 2);
    expect(render.clips[0]).toMatchObject({ stretchedBy: 1 });
    expect(Math.abs(frequencyOf(data, 2, RATE) - 1994)).toBeLessThan(4);
  });

  it('a changed clip can also be reversed, panned and faded, and its file is checked like any other', async () => {
    const { result } = await exportMix(mix([clip(tone, 0, RATE * 2, 100, { speed: 1.1, pitch: -2, reverse: true, pan: 30, fadeInMs: 50 })]), 'flac', '24');
    expect(result.frames).toBe(100 + Math.round((RATE * 2) / 1.1));
    expect(result.verification).toMatchObject({ decodedFrames: result.frames, expectedFrames: result.frames });
    expect(result.clips[0]!.stretchedBy).toBeCloseTo((1.1 * RATE) / Math.round(RATE * 2 ** (-2 / 12)), 12);
  });

  it('speed 1 and pitch 0 are the defaults, and values out of range are refused', async () => {
    const { speed: _s, pitch: _p, ...old } = clip(stereo, 0, 100, 0);
    const saved = await send('PUT', '/api/mix', mix([old as MixClip]));
    expect(((await saved.json()) as MixDoc).clips[0]).toMatchObject({ speed: 1, pitch: 0 });
    await send('PUT', '/api/mix', mix([]));
    for (const [more, why] of [
      [{ speed: 0.4 }, 'A clip\'s speed must be between 0.5 and 2 times its own.'],
      [{ speed: 2.1 }, 'A clip\'s speed must be between 0.5 and 2 times its own.'],
      [{ pitch: 13 }, 'A clip\'s pitch shift must be between −12 and 12 semitones.'],
    ] as const) {
      const res = await send('POST', '/api/mix/preview', mix([clip(stereo, 0, 100, 0, more)]));
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe(why);
    }
    const res = await send('POST', '/api/mix/preview', { ...mix([clip(stereo, 0, 100, 0)]), bpm: 301 });
    expect(((await res.json()) as { error: string }).error).toBe('The tempo of a mix must be between 30 and 300 beats per minute.');
  });
});

/** A stereo 997 Hz sine of `seconds` whose highest sample is `dbfs` below full scale, as a 24-bit file: it measures `dbfs` LUFS. */
function sineWav(seconds: number, dbfs: number): Buffer {
  const frames = Math.round(RATE * seconds);
  const data = Buffer.alloc(frames * 6);
  const amp = 10 ** (dbfs / 20) * 8388607;
  for (let i = 0; i < frames; i++) {
    const v = Math.round(amp * Math.sin((2 * Math.PI * 997 * i) / RATE));
    data.writeIntLE(v, i * 6, 3);
    data.writeIntLE(v, i * 6 + 3, 3);
  }
  return wavFile(data, RATE, 2, 24);
}

describe('loudness', () => {
  let quiet: SourceInfo;
  let louder: SourceInfo;
  beforeAll(async () => {
    quiet = await upload(rig, 'quiet.wav', sineWav(3, -23));
    louder = await upload(rig, 'louder.wav', sineWav(3, -17));
  });

  it('a mix reports the loudness the meter finds: a sine at −23 dBFS on both sides is −23 LUFS', async () => {
    const { render } = await preview(mix([clip(quiet, 0, RATE * 3, 0)]));
    expect(render).toMatchObject({ lufs: -23, loudnessTarget: null, loudnessGainDb: 0, protectionGainDb: 0 });
  });

  it('a target is reached with one gain, and what came out is measured again', async () => {
    const { data, render } = await preview(mix([clip(quiet, 0, RATE * 3, 0)], { loudnessTarget: -16 }));
    expect(render.lufs).toBe(-16);
    expect(render.loudnessGainDb).toBeCloseTo(7, 6);
    expect(render.peak).toBeCloseTo(10 ** (-16 / 20), 4);
    // One gain: every sample is the source sample times it.
    const g = dbToGain(render.loudnessGainDb);
    const src = await pcmOf(quiet, 0, 2000);
    let wrong = 0;
    for (let i = 0; i < 4000; i++) if (data[i] !== Math.fround(src[i]! * g)) wrong++;
    expect(wrong).toBe(0);
  });

  it('"avoid clipping" takes back what a target would push above full scale, and both amounts are reported', async () => {
    // −5 LUFS asks a −23 dBFS sine for +18 dB: fine. The loud file at 0.75 of full scale cannot take that.
    const fine = await preview(mix([clip(quiet, 0, RATE * 3, 0)], { loudnessTarget: -5, avoidClipping: true }));
    expect(fine.render).toMatchObject({ lufs: -5, protectionGainDb: 0, overSamples: 0 });
    const held = await preview(mix([clip(quiet, 0, RATE * 3, 0), clip(loud, 0, RATE, RATE * 3)], { loudnessTarget: -5, avoidClipping: true }));
    expect(held.render.loudnessGainDb).toBeGreaterThan(0);
    expect(held.render.protectionGainDb).toBeLessThan(0);
    expect(held.render.peak).toBeCloseTo(PROTECT_PEAK, 6);
    expect(held.render.overSamples).toBe(0);
    expect(held.render.lufs).toBeLessThan(-5);
    const free = await preview(mix([clip(quiet, 0, RATE * 3, 0), clip(loud, 0, RATE, RATE * 3)], { loudnessTarget: -5 }));
    expect(free.render).toMatchObject({ lufs: -5, protectionGainDb: 0 });
    expect(free.render.overSamples).toBeGreaterThan(0);
  });

  it('audio shorter than one block of the meter has no loudness, and a target leaves it alone', async () => {
    const { data, render } = await preview(mix([clip(stereo, 0, 4410, 0)], { loudnessTarget: -14 }));
    expect(render).toMatchObject({ lufs: null, loudnessGainDb: 0, loudnessTarget: -14 });
    expect(data[200]).toBe(Math.fround(s16(100, 0)));
  });

  it('each clip is measured as it sounds in the mix: with its gain, and a mono clip on both sides', async () => {
    const doc = mix([clip(quiet, 0, RATE * 3, 0), clip(louder, 0, RATE * 3, 0, { gainDb: -2 }), clip(stereo, 0, 100, 0), clip(mono, 0, RATE, 0)]);
    const res = await send('POST', '/api/mix/loudness', doc);
    expect(res.status).toBe(200);
    const found = (await res.json()) as { id: string; lufs: number | null }[];
    expect(found.map((f) => f.id)).toEqual(doc.clips.map((c) => c.id));
    expect(found[0]!.lufs).toBe(-23);
    expect(found[1]!.lufs).toBe(-19);
    expect(found[2]!.lufs).toBeNull();
    // The mono clip alone in a stereo mix is measured on two sides, 3 LU above what one side gives.
    const oneSide = await send('POST', '/api/mix/loudness', mix([clip(mono, 0, RATE, 0)]));
    const alone = ((await oneSide.json()) as { lufs: number }[])[0]!.lufs;
    expect(found[3]!.lufs! - alone).toBeCloseTo(3, 0);
    expect((await send('POST', '/api/mix/loudness', doc, HOSTED_PAGE)).status).toBe(200);
    expect((await send('POST', '/api/mix/loudness', doc, 'https://elsewhere.example')).status).toBe(403);
  });

  it('a target out of range is refused', async () => {
    for (const loudnessTarget of [-41, -4, 'loud']) {
      const res = await send('POST', '/api/mix/preview', { ...mix([clip(stereo, 0, 100, 0)]), loudnessTarget });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('A loudness target must be between -40 and -5 LUFS.');
    }
  });

  it('an exported sample reports its loudness, and a target changes it by one measured gain', async () => {
    const plain = await exportOf(rig, quiet.id, { start: 0, end: RATE * 3, format: 'wav', quality: '24' });
    expect(plain.result.loudness).toEqual({ lufs: -23, peak: expect.closeTo(10 ** (-23 / 20), 5), target: null, gainDb: 0, limited: false, beforeLufs: -23 });
    expect(plain.result.verification.compared).toMatchObject({ identical: true });

    const raised = await exportOf(rig, quiet.id, { start: 0, end: RATE * 3, format: 'wav', quality: 'f32', loudnessTarget: -14 });
    expect(raised.result.loudness).toMatchObject({ lufs: -14, target: -14, limited: false, beforeLufs: -23 });
    expect(raised.result.loudness.gainDb).toBeCloseTo(9, 6);
    const g = dbToGain(raised.result.loudness.gainDb);
    const src = await pcmOf(quiet, 0, 2000);
    const out = wavData(raised.file).data;
    let wrong = 0;
    for (let i = 0; i < 4000; i++) if (out.readFloatLE(i * 4) !== Math.fround(src[i]! * g)) wrong++;
    expect(wrong).toBe(0);

    // The loud file sits at 0.75 of full scale: +2.4 dB is all that fits under −0.1 dBFS.
    const held = await exportOf(rig, loud.id, { start: 0, end: RATE, format: 'wav', quality: 'f32', loudnessTarget: -5 });
    if (held.result.loudness.limited) {
      expect(held.result.loudness.peak).toBeCloseTo(PROTECT_PEAK, 6);
      expect(held.result.loudness.gainDb).toBeCloseTo(20 * Math.log10(PROTECT_PEAK / 0.75), 4);
    } else {
      expect(held.result.loudness.lufs).toBe(-5);
    }

    const short = await exportOf(rig, stereo.id, { start: 0, end: 4410, format: 'wav', quality: '16', loudnessTarget: -14 });
    expect(short.result.loudness).toMatchObject({ lufs: null, gainDb: 0, target: -14 });
    expect(short.result.verification.compared).toMatchObject({ identical: true });

    const bad = await send('POST', `/api/sources/${quiet.id}/exports`, { start: 0, end: 100, format: 'wav', quality: '16', loudnessTarget: 0 });
    expect(bad.status).toBe(400);
  });
});

describe('level', () => {
  const two = () => [clip(loud, 0, 4410, 0), clip(loud, 0, 4410, 0)];

  it('reports samples above full scale, and a float file keeps them', async () => {
    const { result, file } = await exportMix(mix(two()), 'wav', 'f32');
    expect(result.peak).toBe(1.5);
    expect(result.overSamples).toBe(4410 * 2);
    expect(result.verification.compared).toMatchObject({ identical: true });
    expect(wavData(file).data.readFloatLE(40)).toBe(1.5);
  });

  it('an integer file clips them, and the comparison shows by how much', async () => {
    const { result } = await exportMix(mix(two()), 'flac', '16');
    expect(result.overSamples).toBe(4410 * 2);
    expect(result.verification.decodedFrames).toBe(4410);
    expect(result.verification.compared!.identical).toBe(false);
    expect(result.verification.compared!.maxAbsDiff).toBeCloseTo(0.5, 3);
  });

  it('"avoid clipping" lowers the whole mix just enough, and says by how much', async () => {
    const { result, file } = await exportMix(mix(two(), { avoidClipping: true }), 'wav', '24');
    expect(result.overSamples).toBe(0);
    expect(result.peak).toBeCloseTo(PROTECT_PEAK, 6);
    expect(result.protectionGainDb).toBeCloseTo(20 * Math.log10(PROTECT_PEAK / 1.5), 6);
    const pcm = await decodeWith(rig, file, 'wav', 'pcm_s24le');
    expect(pcm.readIntLE(0, 3) / 8388608).toBeCloseTo(PROTECT_PEAK, 5);
    // It does nothing to a mix that does not reach full scale.
    const quiet = await preview(mix([clip(loud, 0, 100, 0)], { avoidClipping: true }));
    expect(quiet.render).toMatchObject({ peak: 0.75, protectionGainDb: 0, overSamples: 0 });
    expect(quiet.data[5]).toBe(0.75);
  });
});

describe('exports of a mix', () => {
  it('a lossy export has the exact length and is recognisably the mix', async () => {
    const doc = mix([clip(stereo, 0, RATE, 0, { gainDb: -12 }), clip(mono, 0, RATE, 22050, { gainDb: -12 })]);
    const { result, file } = await exportMix(doc, 'mp3', '320', 'Två/låtar: mix?');
    expect(result.filename).toBe('Två låtar mix.mp3');
    expect(result.frames).toBe(66150);
    expect(result.verification).toMatchObject({ inputFrames: 66150, expectedFrames: 66150, decodedFrames: 66150, sampleRate: RATE, channels: 2 });
    expect(result.verification.compared!.identical).toBe(false);
    expect(result.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(file.length).toBe(result.bytes);
    const res = await fetch(`${rig.origin}/api/mix/exports/${result.id}?download`, { headers: { range: 'bytes=0-9' } });
    expect(res.status).toBe(206);
    expect(res.headers.get('content-type')).toBe('audio/mpeg');
    expect(res.headers.get('content-disposition')).toContain("filename*=UTF-8''Tv%C3%A5%20l%C3%A5tar%20mix.mp3");
    expect((await res.arrayBuffer()).byteLength).toBe(10);
  });

  it('Opus is written at 48 kHz with the length the mix has at that rate', async () => {
    const { result } = await exportMix(mix([clip(stereo, 0, RATE, 0, { gainDb: -12 })]), 'opus', '128');
    expect(result.verification).toMatchObject({ sampleRate: 48000, expectedFrames: 48000, decodedFrames: 48000, compared: null });
  });

  it('refuses what it cannot do, with a reason', async () => {
    const one = mix([clip(stereo, 0, 100, 0)]);
    for (const [body, status, text] of [
      [{ mix: one, format: 'aiff', quality: '16' }, 400, 'Unknown format'],
      [{ mix: one, format: 'mp3', quality: '999' }, 400, 'Unknown quality'],
      [{ mix: mix([]), format: 'wav', quality: '16' }, 400, 'The mix is empty'],
      [{ format: 'wav', quality: '16' }, 400, 'list of clips'],
    ] as const) {
      const res = await send('POST', '/api/mix/exports', body);
      expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([status, expect.stringContaining(text)]);
    }
    expect((await fetch(`${rig.origin}/api/mix/exports/000000000000`)).status).toBe(404);
    expect((await fetch(`${rig.origin}/api/mix/exports/..%2f..%2fmix`)).status).toBe(404);
  });

  it(`keeps the ${KEPT_MIX_EXPORTS} newest rendered mixes`, async () => {
    const first = await exportMix(mix([clip(stereo, 0, 64, 0)]), 'wav', '16');
    for (let i = 0; i < KEPT_MIX_EXPORTS; i++) await exportMix(mix([clip(stereo, i, i + 64, 0)]), 'wav', '16');
    expect((await fetch(`${rig.origin}/api/mix/exports/${first.result.id}`)).status).toBe(404);
  });
});

describe('a mix that does not hold is refused', () => {
  const cases: [string, () => unknown, number, string][] = [
    ['an unknown source', () => mix([{ ...clip(stereo, 0, 10, 0), sourceId: '0123456789abcdef' }]), 409, 'not loaded'],
    ['a range outside the source', () => mix([clip(stereo, 0, RATE * 2 + 1, 0)]), 400, 'must satisfy'],
    ['an empty range', () => mix([clip(stereo, 10, 10, 0)]), 400, 'must satisfy'],
    ['a fractional position', () => mix([clip(stereo, 0, 10, 1.5)]), 400, 'whole frame'],
    ['a negative position', () => mix([clip(stereo, 0, 10, -1)]), 400, 'whole frame'],
    ['a gain out of range', () => mix([clip(stereo, 0, 10, 0, { gainDb: 30 })]), 400, 'clip gain'],
    ['a gain that is not a number', () => mix([clip(stereo, 0, 10, 0, { gainDb: 'loud' as never })]), 400, 'clip gain'],
    ['a negative fade', () => mix([clip(stereo, 0, 10, 0, { fadeOutMs: -1 })]), 400, 'fade'],
    ['a sample rate none of its sources has', () => mix([clip(stereo, 0, 10, 0)], { sampleRate: 48000 }), 400, 'that of one of its sources (44100 Hz)'],
    ['two clips with one id', () => mix([{ ...clip(stereo, 0, 10, 0), id: 'same' }, { ...clip(stereo, 0, 10, 0), id: 'same' }]), 400, 'own short id'],
    ['more clips than a mix holds', () => mix(Array.from({ length: 65 }, () => clip(stereo, 0, 10, 0))), 400, 'at most 64'],
    ['a mix longer than an hour', () => mix([clip(stereo, 0, 10, RATE * 3600)]), 400, 'at most 60 minutes'],
    ['a mix gain out of range', () => mix([clip(stereo, 0, 10, 0)], { masterGainDb: -100 }), 400, 'mix gain'],
    ['something that is not a mix', () => 'mix', 400, 'list of clips'],
  ];
  it.each(cases)('%s', async (_name, make, status, text) => {
    for (const [method, path] of [['PUT', '/api/mix'], ['POST', '/api/mix/preview']] as const) {
      const res = await send(method, path, make());
      expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([status, expect.stringContaining(text)]);
    }
  });

  it('a mix too long to play here is refused for playing only', async () => {
    const long = mix([clip(stereo, 0, 10, RATE * 601)]);
    expect((await send('POST', '/api/mix/preview', long)).status).toBe(413);
    expect((await send('PUT', '/api/mix', long)).status).toBe(200);
    await send('PUT', '/api/mix', mix([]));
  });

  it('a source with more than two channels is refused by name', async () => {
    const data = Buffer.alloc(100 * 6 * 2);
    const surround = await upload(rig, 'surround.wav', wavFile(data, RATE, 6, 16));
    const res = await send('PUT', '/api/mix', mix([clip(surround, 0, 10, 0)]));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('“surround” has 6 channels; a mix takes mono and stereo sources.');
  });
});

describe('the saved mix', () => {
  it('is kept, cleaned of unknown fields, and loses the clips of a deleted source', async () => {
    const extra = await upload(rig, 'extra.wav', impulseWav());
    const doc = mix([clip(stereo, 0, 100, 0), clip(extra, 0, 480, 50), clip(extra, 480, 960, 500)], { sampleRate: 48000 });
    const saved = await send('PUT', '/api/mix', { ...doc, surprise: true, clips: doc.clips.map((c) => ({ ...c, colour: 'red' })) });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual(doc);
    expect(await (await fetch(`${rig.origin}/api/mix`)).json()).toEqual(doc);

    const gone = await fetch(`${rig.origin}/api/sources/${extra.id}`, { method: 'DELETE', headers: { origin: rig.origin } });
    expect(await gone.json()).toEqual({ ok: true, removedClips: 2 });
    // The rate came from the deleted source: the mix takes the rate of the clip that is left.
    expect(await (await fetch(`${rig.origin}/api/mix`)).json()).toEqual({ ...doc, sampleRate: RATE, clips: [doc.clips[0]] });
    await send('PUT', '/api/mix', mix([]));
    expect(await (await fetch(`${rig.origin}/api/mix`)).json()).toEqual({ sampleRate: 0, clips: [], masterGainDb: 0, avoidClipping: false, loudnessTarget: null, bpm: null });
  });

  it('cannot be changed or rendered from another site, and only the hosted page may read what was measured', async () => {
    const doc = mix([clip(stereo, 0, 100, 0)]);
    for (const origin of ['https://evil.example', 'null']) {
      expect((await send('PUT', '/api/mix', doc, origin)).status).toBe(403);
      expect((await send('POST', '/api/mix/preview', doc, origin)).status).toBe(403);
      expect((await send('POST', '/api/mix/exports', { mix: doc, format: 'wav', quality: '16' }, origin)).status).toBe(403);
    }
    const hosted = await send('POST', '/api/mix/preview', doc, HOSTED_PAGE);
    expect(hosted.status).toBe(200);
    expect(hosted.headers.get('access-control-allow-origin')).toBe(HOSTED_PAGE);
    expect(hosted.headers.get('access-control-expose-headers')).toBe('x-needledrop-render');
    const own = await send('POST', '/api/mix/preview', doc);
    expect(own.headers.get('access-control-allow-origin')).toBeNull();
    expect(own.headers.get('access-control-expose-headers')).toBeNull();
  });
});

describe('starting again', () => {
  it('reads the saved mix back, without the clips of a source that is gone, and clears unfinished renders', async () => {
    const own = await startRig();
    const dataDir = path.join(own.tmp, 'data');
    const options = { dataDir, tools: own.tools, limits: { maxSourceSeconds: 600, maxMediaBytes: 1 << 28 }, port: 0, distDir: null, version: 'test' };
    try {
      const a = await upload(own, 'a.wav', signalWav(1000, RATE, 2, 16));
      const b = await upload(own, 'b.wav', signalWav(1000, 48000, 1, 16));
      const doc: MixDoc = { sampleRate: 48000, clips: [clip(a, 0, 500, 0), clip(b, 0, 500, 100, { gainDb: -3 })], masterGainDb: -1, avoidClipping: true, loudnessTarget: -16, bpm: 124.5 };
      const put = (origin: string, body: unknown) => fetch(`${origin}/api/mix`, { method: 'PUT', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      expect((await put(own.origin, doc)).status).toBe(200);
      await own.app.close();
      await writeFile(path.join(dataDir, 'mixes', 'tmp-0123456789ab.f32'), 'left by a render that was cut short');

      let again = await startApp(options);
      expect(await (await fetch(`${again.url}/api/mix`)).json()).toEqual(doc);
      expect(await readdir(path.join(dataDir, 'mixes'))).toEqual([]);
      await again.close();

      // The source that gave the mix its rate disappears while the server is not running.
      await rm(path.join(dataDir, 'sources', b.id), { recursive: true });
      again = await startApp(options);
      expect(await (await fetch(`${again.url}/api/mix`)).json()).toEqual({ ...doc, sampleRate: RATE, clips: [doc.clips[0]] });
      await again.close();
    } finally {
      await rm(own.tmp, { recursive: true, force: true });
    }
  });
});
