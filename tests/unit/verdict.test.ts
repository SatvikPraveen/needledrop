import { describe, expect, it } from 'vitest';
import type { ExportResult } from '../../shared/protocol.ts';
import { dbfs, exportVerdict, hostOf, roundingBound, sourceNote } from '../../src/ui/verdict.ts';

const base: ExportResult = {
  id: 'abc',
  filename: 'x.wav',
  bytes: 1,
  sha256: '',
  format: 'wav',
  quality: '16',
  start: 0,
  end: 882_000,
  sourceSampleRate: 44100,
  sourceChannels: 2,
  fadeInFrames: 0,
  fadeOutFrames: 0,
  verification: { inputFrames: 882_000, sampleRate: 44100, channels: 2, expectedFrames: 882_000, decodedFrames: 882_000, compared: { identical: true, maxAbsDiff: 0, snrDb: null } },
};
const withV = (over: Partial<ExportResult>, v: Partial<ExportResult['verification']>): ExportResult => ({ ...base, ...over, verification: { ...base.verification, ...v } });

describe('exportVerdict', () => {
  it('identical', () => {
    expect(exportVerdict(base)).toEqual({ level: 'ok', text: 'Checked by decoding the file again: all 882,000 frames are identical to the cut.' });
    expect(exportVerdict({ ...base, fadeInFrames: 10 }).text).toContain('identical to the cut with its fades');
  });

  it('a lossless format that reduced the bit depth says by how much', () => {
    const v = exportVerdict(withV({}, { compared: { identical: false, maxAbsDiff: 1 / 65536, snrDb: 98 } }));
    expect(v.level).toBe('note');
    expect(v.text).toBe('Checked by decoding the file again: it holds 882,000 frames, the exact length. Storing it as 16-bit changed sample values by at most 1.53e-5 of full scale (−96.3 dBFS).');
  });

  it('a lossy format reports length and noise', () => {
    const v = exportVerdict(withV({ format: 'mp3', quality: '320' }, { compared: { identical: false, maxAbsDiff: 0.01, snrDb: 31.26 } }));
    expect(v).toEqual({ level: 'note', text: 'Checked by decoding the file again: it holds 882,000 frames, the exact length. MP3 is lossy, so sample values differ. Measured against the cut, the signal-to-noise ratio is 31.3 dB.' });
  });

  it('a resampled file is compared by length at its own rate', () => {
    const v = exportVerdict(withV({ format: 'opus', quality: '160' }, { sampleRate: 48000, expectedFrames: 960_000, decodedFrames: 960_000, compared: null }));
    expect(v.text).toContain('960,000 frames at 48,000 Hz, the exact length of the 882,000 source frames after resampling from 44,100 Hz');
  });

  it('a mixed-down file says so', () => {
    const v = exportVerdict(withV({ format: 'mp3', quality: '320', sourceChannels: 6 }, { compared: null }));
    expect(v.text).toContain('The file has 2 channels: the 6 source channels were mixed down by the encoder.');
  });

  it('a wrong length is a warning with the size of the error', () => {
    const v = exportVerdict(withV({ format: 'mp3' }, { decodedFrames: 882_441, compared: { identical: false, maxAbsDiff: 0.1, snrDb: 3 } }));
    expect(v).toEqual({ level: 'warn', text: 'Checked by decoding the file again: it holds 882,441 frames where 882,000 were expected, 441 more (10.000 ms).' });
  });
});

describe('notes', () => {
  it('describes the source', () => {
    const m = { codec: 'flac', container: 'flac', sampleRate: 44100, channels: 2, channelLayout: 'stereo', bitRate: null, startTimeUs: 0 };
    expect(sourceNote({ ...m, lossless: true, bitsPerSample: 16 })).toContain('at 16-bit or more is identical');
    expect(sourceNote({ ...m, lossless: true, bitsPerSample: 24 })).toContain('at 24-bit or float is identical');
    expect(sourceNote({ ...m, codec: 'opus', lossless: false, bitsPerSample: null })).toContain('Lossy source');
  });
  it('names the host a source came from, whatever the extractor reported', () => {
    expect(hostOf('https://www.youtube.com/watch?v=x', 'https://youtu.be/x')).toBe('www.youtube.com');
    expect(hostOf('not a url', 'https://youtu.be/x')).toBe('youtu.be');
    expect(hostOf(null, 'https://example.com/a.mp3')).toBe('example.com');
    expect(hostOf('', undefined, 'still not a url')).toBe('a link');
  });
  it('numbers', () => {
    expect(dbfs(1)).toBe('0.0 dBFS');
    expect(dbfs(0.5)).toBe('−6.0 dBFS');
    expect(roundingBound(44100)).toBe('11.3 µs');
    expect(roundingBound(48000)).toBe('10.4 µs');
  });
});
