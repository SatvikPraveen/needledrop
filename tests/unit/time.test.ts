import { describe, expect, it } from 'vitest';
import { formatTime, formatTimeForName, isOnMillisecond, msToFrames, parseTime, usToFrame } from '../../shared/time.ts';

describe('parseTime', () => {
  it.each([
    ['3:10', 190_000_000],
    ['3:10.25', 190_250_000],
    ['03:10.250', 190_250_000],
    ['1:02:03.5', 3_723_500_000],
    ['190', 190_000_000],
    ['190.25', 190_250_000],
    ['190.25s', 190_250_000],
    ['190,25', 190_250_000],
    ['.5', 500_000],
    ['250ms', 250_000],
    ['0.5ms', 500],
    ['3m10s', 190_000_000],
    ['3m', 180_000_000],
    ['1h2m3.5s', 3_723_500_000],
    [' 3 : 10 ', 190_000_000],
    ['0:00.001', 1000],
    ['0:00.0000019', 1],
    ['75:00', 4_500_000_000],
  ])('%s', (text, us) => {
    expect(parseTime(text)).toBe(us);
  });

  it.each(['', 'abc', '3:60', '1:60:00', '3:10:', '-1', '1:2:3:4', '1e3', 'ms', 's', '3::10', '999999999999'])('rejects %j', (text) => {
    expect(parseTime(text)).toBeNull();
  });

  it('does not go through a floating-point parse', () => {
    // 0.1 + 0.2 style errors would show up here.
    expect(parseTime('0.3')).toBe(300_000);
    expect(parseTime('1:23.456789')).toBe(83_456_789);
  });
});

describe('frames', () => {
  it('rounds a time to the nearest frame', () => {
    expect(usToFrame(190_000_000, 44100)).toBe(8_379_000);
    expect(usToFrame(190_000_000, 48000)).toBe(9_120_000);
    expect(usToFrame(1000, 44100)).toBe(44); // 44.1 -> 44
    expect(usToFrame(5000, 44100)).toBe(221); // 220.5 -> 221
  });

  it('a 20 s range at 44.1 kHz is exactly 882000 frames', () => {
    expect(usToFrame(parseTime('3:30')!, 44100) - usToFrame(parseTime('3:10')!, 44100)).toBe(882_000);
  });

  it('formats to the millisecond', () => {
    expect(formatTime(8_379_000, 44100)).toBe('3:10.000');
    expect(formatTime(8_379_022, 44100)).toBe('3:10.000'); // 0.499 ms past
    expect(formatTime(8_379_023, 44100)).toBe('3:10.001');
    expect(formatTime(0, 48000)).toBe('0:00.000');
    expect(formatTime(48000 * 3723 + 24000, 48000)).toBe('1:02:03.500');
    expect(formatTime(48000 * 59 + 47999, 48000)).toBe('1:00.000'); // carries
    expect(formatTime(48000 * 90, 48000, 0)).toBe('1:30');
    expect(formatTime(1, 44100, 6)).toBe('0:00.000023');
  });

  it('a displayed millisecond time parses back to the frame it was typed as', () => {
    for (const rate of [8000, 22050, 44100, 48000, 96000]) {
      for (const us of [0, 1000, 190_000_000, 3_599_999_000]) {
        const frame = usToFrame(us, rate);
        expect(usToFrame(parseTime(formatTime(frame, rate))!, rate)).toBe(frame);
      }
    }
  });

  it('names', () => {
    expect(formatTimeForName(8_379_000, 44100)).toBe('3m10.000s');
    expect(formatTimeForName(48000 * 3723.5, 48000)).toBe('1h2m03.500s');
  });

  it('msToFrames and millisecond boundaries', () => {
    expect(msToFrames(10, 44100)).toBe(441);
    expect(msToFrames(0, 44100)).toBe(0);
    expect(msToFrames(0.001, 44100)).toBe(1);
    expect(isOnMillisecond(441, 44100)).toBe(true);
    expect(isOnMillisecond(44, 44100)).toBe(false);
    expect(isOnMillisecond(48, 48000)).toBe(true);
  });
});
