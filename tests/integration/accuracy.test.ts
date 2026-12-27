/**
 * The accuracy claim, tested with real ffmpeg: a cut starts and ends on the
 * frames that were asked for, in every format, from every kind of source.
 *
 * The test signal encodes each frame's own index, so "the right frames" is a
 * comparison with a formula, not with another decode.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FORMATS, FORMAT_IDS, PEAK_BLOCK } from '../../shared/protocol.ts';
import { parseTime, usToFrame } from '../../shared/time.ts';
import { decodeWith, exportOf, noiseWav, pcm, signal, signalWav, startRig, transcode, upload, wavData, type Rig } from './helpers.ts';

let rig: Rig;
beforeAll(async () => {
  rig = await startRig();
});
afterAll(async () => {
  await rig.close();
});

const RATE = 44100;
const FRAMES = RATE * 12 + 137; // not a whole number of anything
const at = (time: string, rate = RATE) => usToFrame(parseTime(time)!, rate);

describe('a 16-bit lossless source', () => {
  let id: string;
  const source = signalWav(FRAMES, RATE, 2, 16);
  beforeAll(async () => {
    const info = await upload(rig, 'signal16.wav', source);
    expect(info.error).toBeNull();
    id = info.id;
    expect(info.frames).toBe(FRAMES);
    expect(info.media).toMatchObject({ sampleRate: RATE, channels: 2, lossless: true, bitsPerSample: 16, codec: 'pcm_s16le' });
  });

  it('holds every sample of the file, unchanged', async () => {
    const all = await pcm(rig, id, 0, FRAMES);
    expect(all.length).toBe(FRAMES * 2);
    let wrong = 0;
    for (let f = 0; f < FRAMES; f++) {
      if (all[f * 2] !== signal(f, 0, 16) / 32768 || all[f * 2 + 1] !== signal(f, 1, 16) / 32768) wrong++;
    }
    expect(wrong).toBe(0);
  });

  it('cuts 0:03.210 to 0:07.891 as WAV on exactly those frames', async () => {
    const start = at('0:03.210');
    const end = at('0:07.891');
    expect([start, end]).toEqual([141_561, 347_993]);
    const { result, file } = await exportOf(rig, id, { start, end, format: 'wav', quality: '16' });
    const { fmt, data } = wavData(file);
    expect(fmt).toEqual({ format: 1, channels: 2, sampleRate: RATE, bits: 16 });
    expect(data.length).toBe((end - start) * 4);
    let wrong = 0;
    for (let i = 0; i < end - start; i++) {
      if (data.readInt16LE(i * 4) !== signal(start + i, 0, 16) || data.readInt16LE(i * 4 + 2) !== signal(start + i, 1, 16)) wrong++;
    }
    expect(wrong).toBe(0);
    expect(result.verification).toMatchObject({ inputFrames: end - start, decodedFrames: end - start, expectedFrames: end - start, compared: { identical: true, maxAbsDiff: 0 } });
    expect(result.filename).toBe('cut.wav');
  });

  it('cuts a single frame, the first frame and the last frame', async () => {
    for (const start of [0, 12_345, FRAMES - 1]) {
      const { file } = await exportOf(rig, id, { start, end: start + 1, format: 'wav', quality: '16' });
      const { data } = wavData(file);
      expect([data.length, data.readInt16LE(0), data.readInt16LE(2)]).toEqual([4, signal(start, 0, 16), signal(start, 1, 16)]);
    }
  });

  it.each([
    ['wav', '24'],
    ['wav', 'f32'],
    ['flac', '16'],
    ['flac', '24'],
  ] as const)('%s %s is identical to the source over the cut', async (format, quality) => {
    const start = 100_003;
    const end = 300_001;
    const { result, file } = await exportOf(rig, id, { start, end, format, quality });
    expect(result.verification.compared).toMatchObject({ identical: true });
    // Checked again without the server: decode with ffmpeg and compare with the formula.
    const raw = await decodeWith(rig, file, FORMATS[format].ext, 'pcm_s16le');
    expect(raw.length).toBe((end - start) * 4);
    let wrong = 0;
    for (let i = 0; i < end - start; i++) {
      if (raw.readInt16LE(i * 4) !== signal(start + i, 0, 16) || raw.readInt16LE(i * 4 + 2) !== signal(start + i, 1, 16)) wrong++;
    }
    expect(wrong).toBe(0);
  });

  it.each(FORMAT_IDS.filter((f) => !FORMATS[f].lossless).flatMap((f) => FORMATS[f].qualities.map((q) => [f, q.id] as const)))(
    '%s %s decodes to exactly the expected number of frames',
    async (format, quality) => {
      const start = at('0:02.000');
      const end = at('0:05.250');
      const { result } = await exportOf(rig, id, { start, end, format, quality });
      const v = result.verification;
      expect(v.inputFrames).toBe(end - start);
      expect(v.expectedFrames).toBe(format === 'opus' ? Math.round(((end - start) * 48000) / RATE) : end - start);
      expect(v.decodedFrames).toBe(v.expectedFrames);
      expect(v.sampleRate).toBe(format === 'opus' ? 48000 : RATE);
    },
  );

  it('applies fades to the cut and nothing else', async () => {
    const start = 50_000;
    const end = 60_000;
    const { result, file } = await exportOf(rig, id, { start, end, format: 'wav', quality: 'f32', fadeInMs: 10, fadeOutMs: 20 });
    expect([result.fadeInFrames, result.fadeOutFrames]).toEqual([441, 882]);
    const { data } = wavData(file);
    const got = new Float32Array(new Uint8Array(data).buffer);
    const want = (i: number) => signal(start + i, 0, 16) / 32768;
    expect(got[0]).toBe(0);
    expect(got[(end - start - 1) * 2]).toBe(0);
    for (const i of [441, 5000, end - start - 883]) expect(got[i * 2]).toBe(want(i));
    const mid = Math.fround(want(220) * (0.5 - 0.5 * Math.cos((Math.PI * 220) / 441)));
    expect(got[220 * 2]).toBeCloseTo(mid, 6);
    // Fade-out mirrors fade-in: frame k from the end has the gain of frame k of a fade-in.
    const k = 300;
    const tail = end - start - 1 - k;
    expect(got[tail * 2]).toBeCloseTo(want(tail) * (0.5 - 0.5 * Math.cos((Math.PI * k) / 882)), 6);
  });

  it('serves a 16-bit WAV view whose bytes are the source file, at any byte range', async () => {
    const whole = Buffer.from(await (await fetch(`${rig.origin}/api/sources/${id}/audio.wav`)).arrayBuffer());
    expect(whole.equals(source)).toBe(true);
    for (const [from, to] of [[0, 43], [10, 101], [45, 1001], [44 + 4 * 99_999 + 3, 44 + 4 * 180_000 + 1], [source.length - 5, source.length - 1]] as const) {
      const res = await fetch(`${rig.origin}/api/sources/${id}/audio.wav`, { headers: { range: `bytes=${from}-${to}` } });
      expect(res.status).toBe(206);
      expect(res.headers.get('content-range')).toBe(`bytes ${from}-${to}/${source.length}`);
      expect(Buffer.from(await res.arrayBuffer()).equals(source.subarray(from, to + 1))).toBe(true);
    }
  });

  it('draws from peaks that match the samples', async () => {
    const peaks = async (start: number, end: number, buckets: number) =>
      new Float32Array(await (await fetch(`${rig.origin}/api/sources/${id}/peaks?start=${start}&end=${end}&buckets=${buckets}`)).arrayBuffer());
    const brute = (f0: number, f1: number) => {
      let lo = Infinity;
      let hi = -Infinity;
      for (let f = f0; f < f1; f++) for (let c = 0; c < 2; c++) {
        const v = signal(f, c, 16) / 32768;
        lo = Math.min(lo, v);
        hi = Math.max(hi, v);
      }
      return [lo, hi];
    };
    // Narrow buckets: exact.
    const start = 1001;
    const end = 1001 + 3000;
    const fine = await peaks(start, end, 100);
    for (let i = 0; i < 100; i++) expect([fine[i * 2], fine[i * 2 + 1]]).toEqual(brute(start + i * 30, start + (i + 1) * 30));
    // One bucket per frame: the two channels of that frame.
    const single = await peaks(77, 87, 10);
    for (let i = 0; i < 10; i++) expect([single[i * 2], single[i * 2 + 1]]).toEqual(brute(77 + i, 78 + i));
    // Wide buckets: answered from the index, which is exact on whole blocks.
    const wide = await peaks(0, PEAK_BLOCK * 400, 100);
    for (let i = 0; i < 100; i++) expect([wide[i * 2], wide[i * 2 + 1]]).toEqual(brute(i * PEAK_BLOCK * 4, (i + 1) * PEAK_BLOCK * 4));
    // The whole file, last partial block included.
    const all = await peaks(0, FRAMES, 1);
    expect([all[0], all[1]]).toEqual(brute(0, FRAMES));
  });
});

describe('a 24-bit, 48 kHz, mono source', () => {
  it('survives WAV 24, FLAC 24 and float exports bit for bit', async () => {
    const frames = 48000 * 3 + 11;
    const info = await upload(rig, 'signal24.wav', signalWav(frames, 48000, 1, 24));
    expect(info).toMatchObject({ frames, media: { bitsPerSample: 24, channels: 1, sampleRate: 48000 } });
    const start = at('0:01.001', 48000);
    const end = at('0:02.999', 48000);
    expect(end - start).toBe(95_904);
    for (const [format, quality] of [['wav', '24'], ['flac', '24'], ['wav', 'f32']] as const) {
      const { result, file } = await exportOf(rig, info.id, { start, end, format, quality });
      expect(result.verification.compared).toMatchObject({ identical: true });
      const raw = await decodeWith(rig, file, FORMATS[format].ext, 'pcm_s24le');
      expect(raw.length).toBe((end - start) * 3);
      let wrong = 0;
      for (let i = 0; i < end - start; i++) if (raw.readIntLE(i * 3, 3) !== signal(start + i, 0, 24)) wrong++;
      expect(wrong).toBe(0);
    }
    // 16-bit from 24-bit is a declared reduction: reported, not hidden.
    const { result } = await exportOf(rig, info.id, { start, end, format: 'wav', quality: '16' });
    expect(result.verification.compared!.identical).toBe(false);
    expect(result.verification.compared!.maxAbsDiff).toBeLessThanOrEqual(1 / 65536 + 1e-9);
  });
});

describe('lossy sources keep their timeline', () => {
  const frames = 48000 * 4;
  const { wav, left } = noiseWav(frames, 48000);

  /** The shift, in frames, at which the decoded audio best matches the original. 0 means aligned. */
  function lag(decoded: Float32Array, channels: number): number {
    let best = -Infinity;
    let bestLag = 0;
    for (let l = -2500; l <= 2500; l++) {
      let s = 0;
      for (let i = 48000; i < 48000 + 20000; i++) s += left[i]! * (decoded[(i + l) * channels] ?? 0);
      if (s > best) {
        best = s;
        bestLag = l;
      }
    }
    return bestLag;
  }

  it.each([
    ['mp3', 'noise.mp3', ['-c:a', 'libmp3lame', '-b:a', '192k']],
    ['aac in m4a', 'noise.m4a', ['-c:a', 'aac', '-b:a', '192k']],
    ['opus in webm', 'noise.webm', ['-c:a', 'libopus', '-b:a', '128k']],
    ['opus in ogg', 'noise.opus', ['-c:a', 'libopus', '-b:a', '128k']],
    ['flac', 'noise.flac', ['-c:a', 'flac']],
  ] as const)('%s: same length, no offset', async (_label, name, args) => {
    const info = await upload(rig, name, await transcode(rig, wav, name, [...args]));
    expect(info.error).toBeNull();
    expect(info.frames).toBe(frames);
    expect(lag(await pcm(rig, info.id, 0, frames), 2)).toBe(0);
  });

  it('a soundtrack that starts 0.5 s after its video is padded, so times match the player', async () => {
    const mkv = await transcode(rig, wav, 'late.mkv', ['-c:v', 'mpeg4', '-c:a', 'flac'], ['-f', 'lavfi', '-i', 'color=s=64x64:d=4.5:r=10', '-itsoffset', '0.5']);
    const info = await upload(rig, 'late.mkv', mkv);
    expect(info.error).toBeNull();
    expect(info.media!.startTimeUs).toBe(500_000);
    expect(info.frames).toBe(frames + 24000);
    const head = await pcm(rig, info.id, 0, 24002);
    expect(head.subarray(0, 48000).every((v) => v === 0)).toBe(true);
    expect([head[48000], head[48002]]).toEqual([left[0], left[1]]);
  });
});

describe('what cannot be loaded says why', () => {
  it('a file that is not media', async () => {
    const info = await upload(rig, 'notes.txt', Buffer.from('this is not audio\n'.repeat(50)));
    expect(info.state).toBe('error');
    expect(info.error).toMatch(/not a media file|no audio/i);
  });

  // ffmpeg 9.1 refuses both of these by itself; the test pins that Needledrop refuses them first, with its own reason.
  it('a playlist that points at a real audio file on this machine is refused before any tool opens it', async () => {
    const { writeFile } = await import('node:fs/promises');
    const path = await import('node:path');
    const target = path.join(rig.tmp, 'private.wav');
    await writeFile(target, signalWav(8000, 8000, 1, 16));
    for (const [name, text] of [
      ['list.m3u8', `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1.0,\n${target}\n#EXT-X-ENDLIST\n`],
      ['list.txt', `ffconcat version 1.0\nfile '${target}'\n`],
    ] as const) {
      const info = await upload(rig, name, Buffer.from(text));
      expect([name, info.state, info.frames]).toEqual([name, 'error', 0]);
      expect(info.error).toMatch(/playlist, not audio/);
    }
  });

  it('a range outside the source', async () => {
    const info = await upload(rig, 'tiny.wav', signalWav(1000, 8000, 1, 16));
    const res = await fetch(`${rig.origin}/api/sources/${info.id}/exports`, {
      method: 'POST',
      headers: { origin: rig.origin },
      body: JSON.stringify({ start: 0, end: 1001, format: 'wav', quality: '16', name: 'x' }),
    });
    expect(res.status).toBe(400);
  });
});
