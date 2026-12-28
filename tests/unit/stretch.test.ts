import { describe, expect, it } from 'vitest';
import { stretch, timingBound } from '../../server/stretch.ts';

const RATE = 44100;

function sine(frames: number, hz: number, amp = 0.5, channels = 1): Float32Array {
  const a = new Float32Array(frames * channels);
  for (let i = 0; i < frames; i++) for (let c = 0; c < channels; c++) a[i * channels + c] = amp * Math.sin((2 * Math.PI * hz * i) / RATE);
  return a;
}

/** Upward zero crossings per second over the middle of a mono signal. */
function frequency(a: Float32Array): number {
  const lo = Math.floor(a.length * 0.1);
  const hi = Math.floor(a.length * 0.9);
  let n = 0;
  for (let i = lo + 1; i < hi; i++) if (a[i - 1]! <= 0 && a[i]! > 0) n++;
  return (n * RATE) / (hi - lo);
}

function rms(a: Float32Array, lo: number, hi: number): number {
  let s = 0;
  for (let i = lo; i < hi; i++) s += a[i]! * a[i]!;
  return Math.sqrt(s / (hi - lo));
}

describe('time-stretching', () => {
  for (const speed of [0.5, 0.8, 0.9, 1.1, 1.25, 2]) {
    it(`a tone at speed ${speed} keeps its pitch and its level, and has exactly the length asked for`, async () => {
      const input = sine(RATE * 4, 440);
      const frames = Math.round((RATE * 4) / speed);
      const out = await stretch(input, 1, RATE, speed, frames);
      expect(out.length).toBe(frames);
      expect(Math.abs(frequency(out) - 440)).toBeLessThan(1.5);
      const level = rms(out, Math.floor(frames * 0.1), Math.floor(frames * 0.9));
      expect(Math.abs(20 * Math.log10(level / (0.5 / Math.SQRT2)))).toBeLessThan(0.5);
    });
  }

  it('a low tone stays in phase: no dips where pieces meet', async () => {
    const out = await stretch(sine(RATE * 3, 55), 1, RATE, 0.87, Math.round((RATE * 3) / 0.87));
    // Short-time level over 20 ms windows through the middle never falls far below the tone's.
    let lowest = Infinity;
    for (let i = RATE; i < out.length - RATE; i += 441) lowest = Math.min(lowest, rms(out, i, i + 882 * 2));
    expect(20 * Math.log10(lowest / (0.5 / Math.SQRT2))).toBeGreaterThan(-1.5);
  });

  for (const speed of [0.75, 0.9, 1.1, 1.3]) {
    it(`sounds stay where the speed puts them, within the reach, at speed ${speed}`, async () => {
      // A click every 0.4 s over a quiet tone.
      const input = sine(RATE * 6, 220, 0.02);
      const clicks: number[] = [];
      for (let at = 5000; at < input.length - 2000; at += 17640) {
        clicks.push(at);
        for (let i = 0; i < 200; i++) input[at + i]! += 0.8 * Math.exp(-i / 30) * (i % 2 ? -1 : 1);
      }
      const frames = Math.round(input.length / speed);
      const out = await stretch(input, 1, RATE, speed, frames);
      let worst = 0;
      for (const c of clicks) {
        const want = c / speed;
        // The loudest sample near where the click should be.
        let peak = Math.max(0, Math.floor(want - 3000));
        for (let i = peak; i < Math.min(frames, want + 3000); i++) if (Math.abs(out[i]!) > Math.abs(out[peak]!)) peak = i;
        expect(Math.abs(out[peak]!)).toBeGreaterThan(0.2);
        worst = Math.max(worst, Math.abs(peak - want));
      }
      // The reach is in input time, so in the output it is divided by the speed; a copy of the click up to a
      // quarter piece off the centre of its piece adds a little; and a few frames for the click's own shape.
      expect(worst).toBeLessThanOrEqual(timingBound(RATE, speed) + 8);
    });
  }

  it('treats both channels alike, so the stereo image does not move', async () => {
    const input = new Float32Array(RATE * 2 * 2);
    for (let i = 0; i < RATE * 2; i++) {
      const v = Math.sin((2 * Math.PI * 330 * i) / RATE);
      input[i * 2] = 0.5 * v;
      input[i * 2 + 1] = 0.25 * v;
    }
    const frames = Math.round((RATE * 2) / 1.2);
    const out = await stretch(input, 2, RATE, 1.2, frames);
    expect(out.length).toBe(frames * 2);
    let wrong = 0;
    for (let i = 0; i < frames; i++) if (Math.abs(out[i * 2 + 1]! - out[i * 2]! / 2) > 1e-6) wrong++;
    expect(wrong).toBe(0);
  });

  it('at speed 1 gives the input back, to within rounding', async () => {
    const input = sine(RATE, 440);
    const out = await stretch(input, 1, RATE, 1, RATE);
    let worst = 0;
    for (let i = 0; i < RATE; i++) worst = Math.max(worst, Math.abs(out[i]! - input[i]!));
    expect(worst).toBeLessThan(1e-6);
  });

  it('nothing in, nothing out; and a stretch can be stopped', async () => {
    expect((await stretch(new Float32Array(0), 2, RATE, 1.5, 100)).length).toBe(200);
    const stop = new AbortController();
    stop.abort();
    await expect(stretch(sine(RATE * 10, 440), 1, RATE, 1.5, RATE * 6, stop.signal)).rejects.toThrow();
  });
});
