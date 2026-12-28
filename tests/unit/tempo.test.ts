import { describe, expect, it } from 'vitest';
import { beatFrame, checkGrid, firstBeatFrom, nearestBeat, startsBar } from '../../shared/beats.ts';
import { fft, onsetEnvelope, tempoOf, windowFor, ENVELOPE_RATE, ONSET_IN_WINDOW } from '../../server/tempo.ts';

/** `seconds` of clicks at `bpm`, the first at frame `first`: each a short decaying burst of noise. */
function clicks(rate: number, seconds: number, bpm: number, first: number, noise = 0): Float32Array {
  const out = new Float32Array(Math.round(rate * seconds));
  // mulberry32: a small generator without a short cycle.
  let seed = 12345;
  const rand = () => {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2147483648 - 1;
  };
  if (noise) for (let i = 0; i < out.length; i++) out[i] = noise * rand();
  const period = (rate * 60) / bpm;
  for (let k = 0; ; k++) {
    const at = Math.round(first + k * period);
    if (at >= out.length) break;
    for (let i = 0; i < 400 && at + i < out.length; i++) out[at + i]! += 0.8 * rand() * Math.exp(-i / 60);
  }
  return out;
}

async function estimate(rate: number, mono: Float32Array): Promise<{ bpm: number; first: number; confidence: number } | null> {
  const n = windowFor(rate);
  const hop = Math.round(rate / ENVELOPE_RATE);
  const found = tempoOf(await onsetEnvelope(mono, n, hop));
  if (!found) return null;
  const beat = found.period * hop;
  let first = found.phase * hop + n * ONSET_IN_WINDOW;
  first -= Math.floor(first / beat) * beat;
  return { bpm: (60 * rate) / beat, first, confidence: found.confidence };
}

describe('fft', () => {
  it('finds a sine in its bin', () => {
    const n = 64;
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    for (let i = 0; i < n; i++) re[i] = Math.cos((2 * Math.PI * 5 * i) / n);
    fft(re, im);
    const mag = Array.from(re, (r, i) => Math.hypot(r, im[i]!));
    expect(mag[5]).toBeCloseTo(n / 2, 9);
    expect(mag[59]).toBeCloseTo(n / 2, 9);
    expect(Math.max(...mag.filter((_, i) => i !== 5 && i !== 59))).toBeLessThan(1e-9);
  });
});

describe('tempo of a click track', () => {
  for (const [rate, bpm, first] of [
    [44100, 120, 1000],
    [44100, 128, 7000],
    [48000, 90, 20000],
    [48000, 174, 300],
    [44100, 100.5, 12345],
    [22050, 140, 5000],
  ] as const) {
    it(`${bpm} BPM at ${rate} Hz, first click at frame ${first}`, async () => {
      const got = (await estimate(rate, clicks(rate, 60, bpm, first, 0.01)))!;
      expect(got).not.toBeNull();
      // A pulse and the pulse at half its speed repeat alike; fast tempos may be reported an octave down.
      const octave = bpm > 160 && Math.abs(got.bpm - bpm / 2) < 0.02 ? 2 : 1;
      expect(Math.abs(got.bpm * octave - bpm)).toBeLessThan(0.02);
      const beat = (rate * 60) / bpm;
      // Distance from the found beat position to the nearest true click, in milliseconds.
      const off = ((((got.first - first) % beat) + beat * 1.5) % beat) - beat / 2;
      expect(Math.abs((off * 1000) / rate)).toBeLessThan(6);
      expect(got.confidence).toBeGreaterThan(0.3);
    });
  }

  it('silence and noise without a pulse have no tempo or little confidence', async () => {
    expect(await estimate(44100, new Float32Array(44100 * 20))).toBeNull();
    const noise = await estimate(44100, clicks(44100, 30, 120, 44100 * 100, 0.3));
    expect(noise === null || noise.confidence < 0.1).toBe(true);
  });
});

describe('a beat grid', () => {
  const grid = { bpm: 128, anchor: 1000, beatsPerBar: 4 };
  it('puts each beat on the frame nearest its exact time, without drift', () => {
    expect(beatFrame(grid, 44100, 0)).toBe(1000);
    expect(beatFrame(grid, 44100, 1)).toBe(Math.round(1000 + 20671.875));
    expect(beatFrame(grid, 44100, 1000)).toBe(Math.round(1000 + 20671875));
    expect(beatFrame(grid, 44100, -1)).toBe(Math.round(1000 - 20671.875));
  });
  it('finds the nearest beat and the first beat from a frame', () => {
    expect(nearestBeat(grid, 44100, 1000)).toBe(0);
    expect(nearestBeat(grid, 44100, 11000)).toBe(0);
    expect(nearestBeat(grid, 44100, 12000)).toBe(1);
    expect(firstBeatFrom(grid, 44100, 1000)).toBe(0);
    expect(firstBeatFrom(grid, 44100, 1001)).toBe(1);
    expect(firstBeatFrom(grid, 44100, 0) === 0).toBe(true);
    expect(firstBeatFrom(grid, 44100, 21672)).toBe(1);
    expect(firstBeatFrom(grid, 44100, 21673)).toBe(2);
  });
  it('knows which beats start a bar', () => {
    expect([-4, -1, 0, 1, 4, 7, 8].map((k) => startsBar(grid, k))).toEqual([true, false, true, false, true, false, true]);
  });
  it('is checked before it is kept', () => {
    expect(checkGrid(null, 100)).toBeNull();
    expect(checkGrid({ bpm: 120, anchor: 5 }, 100)).toEqual({ bpm: 120, anchor: 5, beatsPerBar: 4 });
    expect(() => checkGrid({ bpm: 10, anchor: 5 }, 100)).toThrow('between 30 and 300');
    expect(() => checkGrid({ bpm: 120, anchor: 101 }, 100)).toThrow('first beat');
    expect(() => checkGrid({ bpm: 120, anchor: 5, beatsPerBar: 0 }, 100)).toThrow('A bar has');
  });
});
