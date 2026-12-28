import { describe, expect, it } from 'vitest';
import { PROTECT_PEAK } from '../../shared/mix.ts';
import { gainToTarget, parseLoudness } from '../../server/loudness.ts';

const summary = (i: string) => `[Parsed_ebur128_0 @ 0x7b6543cb40] Summary:\n\n  Integrated loudness:\n    I:         ${i} LUFS\n    Threshold: -33.0 LUFS\n\n  Loudness range:\n    LRA:         0.0 LU\n`;

describe('reading the meter', () => {
  it('takes the integrated loudness from the summary', () => {
    expect(parseLoudness(summary('-23.0'))).toBe(-23);
    expect(parseLoudness(summary('-9.4'))).toBe(-9.4);
    expect(parseLoudness(summary('2.1'))).toBe(2.1);
  });
  it('reads the last summary, not a line printed while measuring', () => {
    expect(parseLoudness(`t: 0.4 TARGET:-23 LUFS M: -30.1 S:-120.7 I: -30.1 LUFS LRA: 0.0 LU\n${summary('-18.7')}`)).toBe(-18.7);
  });
  it('gives no number when there was nothing to measure', () => {
    expect(parseLoudness(summary('-70.0'))).toBeNull();
    expect(parseLoudness(summary('-inf'))).toBeNull();
    expect(parseLoudness(summary('nan'))).toBeNull();
  });
  it('fails when the meter printed no summary', () => {
    expect(() => parseLoudness('Error opening input file')).toThrow('The loudness meter gave no result.');
  });
});

describe('the gain to a target', () => {
  it('is the difference in decibels', () => {
    expect(gainToTarget(-23, -14, 0.05)).toEqual({ gain: 10 ** (9 / 20), limited: false });
    expect(gainToTarget(-10, -16, 0.9)).toEqual({ gain: 10 ** (-6 / 20), limited: false });
    expect(gainToTarget(-14, -14, 0.5)).toEqual({ gain: 1, limited: false });
  });
  it('is held back so that the highest sample stays at −0.1 dBFS', () => {
    const { gain, limited } = gainToTarget(-20, -10, 0.5);
    expect(limited).toBe(true);
    expect(gain * 0.5).toBeCloseTo(PROTECT_PEAK, 12);
  });
  it('never lowers audio that is already at full scale when asked to raise it', () => {
    expect(gainToTarget(-20, -10, 1)).toEqual({ gain: 1, limited: true });
    expect(gainToTarget(-20, -10, 1.4)).toEqual({ gain: 1, limited: true });
  });
  it('silence takes any gain', () => {
    expect(gainToTarget(-30, -20, 0).limited).toBe(false);
  });
});
