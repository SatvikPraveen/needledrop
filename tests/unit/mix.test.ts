import { describe, expect, it } from 'vitest';
import { clipFrames, dbToGain, fadeAt, fadeGain, fitFades, mixLength, panGains, PROTECT_PEAK, rescaleFrame } from '../../shared/mix.ts';

describe('gain', () => {
  it('0 dB is exactly 1, so an unchanged clip is not touched', () => {
    expect(dbToGain(0)).toBe(1);
    expect(dbToGain(-0)).toBe(1);
  });
  it('follows 20 log10', () => {
    expect(dbToGain(20)).toBeCloseTo(10, 12);
    expect(dbToGain(-6)).toBeCloseTo(0.501187, 6);
    expect(20 * Math.log10(PROTECT_PEAK)).toBeCloseTo(-0.1, 12);
  });
});

describe('pan', () => {
  it('leaves both sides exactly as they are in the middle', () => {
    expect(panGains(0)).toEqual([1, 1]);
  });
  it('lowers only the side the sound moves away from, down to silence', () => {
    expect(panGains(50)).toEqual([0.5, 1]);
    expect(panGains(-25)).toEqual([1, 0.75]);
    expect(panGains(100)).toEqual([0, 1]);
    expect(panGains(-100)).toEqual([1, 0]);
  });
});

describe('fades', () => {
  it('fit the clip: each at most its length, shortened in proportion when they collide', () => {
    expect(fitFades(1000, 100, 200)).toEqual({ fadeIn: 100, fadeOut: 200 });
    expect(fitFades(1000, 5000, 0)).toEqual({ fadeIn: 1000, fadeOut: 0 });
    expect(fitFades(1000, 600, 600)).toEqual({ fadeIn: 500, fadeOut: 500 });
    expect(fitFades(900, 2000, 1000)).toEqual({ fadeIn: 450, fadeOut: 450 });
    expect(fitFades(10, 3, 9)).toEqual({ fadeIn: 2, fadeOut: 8 });
    expect(fitFades(1, 1, 1)).toEqual({ fadeIn: 0, fadeOut: 1 });
  });
  it('are exactly 1 outside the faded frames and mirror each other', () => {
    expect(fadeAt(0, 1000, 100, 100)).toBe(0);
    expect(fadeAt(999, 1000, 100, 100)).toBe(0);
    expect(fadeAt(100, 1000, 100, 100)).toBe(1);
    expect(fadeAt(899, 1000, 100, 100)).toBe(1);
    expect(fadeAt(500, 1000, 0, 0)).toBe(1);
    for (const i of [1, 17, 50, 99]) expect(fadeAt(i, 1000, 100, 100)).toBe(fadeAt(999 - i, 1000, 100, 100));
    expect(fadeAt(50, 1000, 100, 0)).toBeCloseTo(0.5, 12);
    expect(fadeAt(50, 1000, 100, 0)).toBe(fadeGain(50, 100));
  });
  it('a crossfade of equal fades keeps a steady level to within one step of the fade', () => {
    // Clip B starts n frames before clip A ends: A's fade-out and B's fade-in overlap.
    const n = 4410;
    for (const i of [0, 1, 1000, 2205, 4409]) {
      const sum = fadeAt(10_000 - n + i, 10_000, 0, n) + fadeAt(i, 10_000, n, 0);
      expect(Math.abs(sum - 1)).toBeLessThan(Math.PI / (2 * n));
    }
  });
});

describe('placing', () => {
  it('a clip keeps its frames at the same rate and takes the nearest count at another', () => {
    expect(clipFrames(12345, 44100, 44100)).toBe(12345);
    expect(clipFrames(48000, 48000, 44100)).toBe(44100);
    expect(clipFrames(43200, 48000, 44100)).toBe(39690);
    expect(clipFrames(44101, 44100, 48000)).toBe(48001);
    expect(clipFrames(1, 192000, 8000)).toBe(1);
  });
  it('a position moves to the nearest frame of another rate', () => {
    expect(rescaleFrame(44100, 44100, 48000)).toBe(48000);
    expect(rescaleFrame(1, 44100, 48000)).toBe(1);
    expect(rescaleFrame(777, 48000, 48000)).toBe(777);
  });
  it('a mix ends where its last clip ends', () => {
    expect(mixLength([])).toBe(0);
    expect(mixLength([{ at: 100, frames: 50 }, { at: 0, frames: 120 }, { at: 149, frames: 1 }])).toBe(150);
  });
});
