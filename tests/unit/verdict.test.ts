import { describe, expect, it } from 'vitest';
import type { ExportResult } from '../../shared/protocol.ts';
import type { MixExportResult } from '../../shared/mix.ts';
import { db, dbfs, exportVerdict, hostOf, levelNote, loudnessNote, mixLoudnessNote, mixVerdict, roundingBound, sourceNote } from '../../src/ui/verdict.ts';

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
  loudness: { lufs: -18.3, peak: 0.5, target: null, gainDb: 0, limited: false, beforeLufs: -18.3 },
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

describe('mixVerdict', () => {
  const mix: MixExportResult = {
    id: 'abc',
    filename: 'mix.wav',
    bytes: 1,
    sha256: '',
    format: 'wav',
    quality: 'f32',
    sampleRate: 44100,
    channels: 2,
    frames: 66_150,
    peak: 0.5,
    masterGainDb: 0,
    protectionGainDb: 0,
    overSamples: 0,
    lufs: -18.3,
    loudnessTarget: null,
    loudnessGainDb: 0,
    clips: [],
    verification: { inputFrames: 66_150, sampleRate: 44100, channels: 2, expectedFrames: 66_150, decodedFrames: 66_150, compared: { identical: true, maxAbsDiff: 0, snrDb: null } },
  };
  const lossy = { identical: false, maxAbsDiff: 0.02, snrDb: 35.2 };

  it('an identical file says so, with the measured level', () => {
    expect(mixVerdict(mix)).toEqual({ level: 'ok', text: 'Checked by decoding the file again: all 66,150 frames are identical to the mix. Its highest sample is at −6.0 dBFS.' });
  });

  it('a lossy file has the exact length and is measured against the mix', () => {
    const v = mixVerdict({ ...mix, format: 'mp3', quality: '320', verification: { ...mix.verification, compared: lossy } });
    expect(v.level).toBe('note');
    expect(v.text).toBe('Checked by decoding the file again: it holds 66,150 frames, the exact length. MP3 is lossy, so sample values differ. Measured against the mix, the signal-to-noise ratio is 35.2 dB. Its highest sample is at −6.0 dBFS.');
  });

  it('a resampled file names the frames of the mix, not of a source', () => {
    const v = mixVerdict({ ...mix, format: 'opus', quality: '128', verification: { ...mix.verification, sampleRate: 48000, expectedFrames: 72_000, decodedFrames: 72_000, compared: null } });
    expect(v.text).toContain('it holds 72,000 frames at 48,000 Hz, the exact length of the 66,150 frames of the mix after resampling from 44,100 Hz');
  });

  it('says when the mix was lowered to avoid clipping', () => {
    const v = mixVerdict({ ...mix, peak: 0.98855, protectionGainDb: -3.62 });
    expect(v.level).toBe('ok');
    expect(v.text).toContain('Its highest sample is at −0.1 dBFS. The whole mix was lowered by 3.6 dB to keep it below full scale.');
  });

  it('samples above full scale: kept by a float file, a warning for every other format', () => {
    const over = { ...mix, peak: 1.5, overSamples: 8820 };
    const float = mixVerdict(over);
    expect(float.level).toBe('ok');
    expect(float.text).toContain('Its highest sample is at 3.5 dBFS. 8,820 of its samples are above full scale. A 32-bit float file keeps them as they are; a player or an integer format clips them.');
    const flac = mixVerdict({ ...over, format: 'flac', quality: '16', verification: { ...mix.verification, compared: { identical: false, maxAbsDiff: 0.5, snrDb: 12 } } });
    expect(flac.level).toBe('warn');
    expect(flac.text).toContain('In this file they are clipped. Lower the mix gain, or turn on “Avoid clipping”.');
    const mp3 = mixVerdict({ ...over, format: 'mp3', quality: '320', verification: { ...mix.verification, compared: lossy } });
    expect(mp3.level).toBe('warn');
    expect(mp3.text).toContain('A lossy file distorts or clips there.');
  });

  it('a wrong length outranks everything else', () => {
    const v = mixVerdict({ ...mix, overSamples: 3, peak: 1.2, verification: { ...mix.verification, decodedFrames: 66_100 } });
    expect(v.level).toBe('warn');
    expect(v.text).toContain('it holds 66,100 frames where 66,150 were expected, 50 fewer');
  });

  it('levels and gains read with a proper minus sign', () => {
    expect(db(-3.5)).toBe('−3.5 dB');
    expect(db(2)).toBe('+2.0 dB');
    expect(levelNote({ peak: 0, protectionGainDb: 0, overSamples: 0 })).toBe('It is silent.');
  });
});

describe('loudness sentences', () => {
  const l = { lufs: -18.3, peak: 0.5, target: null, gainDb: 0, limited: false, beforeLufs: -18.3 };
  it('a sample: what it measures, and what a target did', () => {
    expect(loudnessNote(l)).toBe('Loudness −18.3 LUFS.');
    expect(loudnessNote({ ...l, lufs: null, beforeLufs: null })).toBe('');
    expect(loudnessNote({ ...l, lufs: null, beforeLufs: null, target: -14 })).toBe('Its loudness could not be measured (it is shorter than 0.4 s or too quiet), so its level was left as it is.');
    expect(loudnessNote({ ...l, target: -18.3 })).toBe('Loudness −18.3 LUFS: already at the target.');
    expect(loudnessNote({ ...l, lufs: -14, target: -14, gainDb: 4.3 })).toBe('Raised by 4.3 dB, from −18.3 LUFS to −14.0 LUFS.');
    expect(loudnessNote({ ...l, lufs: -23, target: -23, gainDb: -4.7 })).toBe('Lowered by 4.7 dB, from −18.3 LUFS to −23.0 LUFS.');
    expect(loudnessNote({ ...l, lufs: -16.2, target: -14, gainDb: 2.1, limited: true })).toBe('Raised by 2.1 dB, from −18.3 LUFS to −16.2 LUFS. The target of −14.0 LUFS would push its highest sample above full scale.');
    expect(loudnessNote({ ...l, target: -14, limited: true })).toBe('Loudness −18.3 LUFS, left as it is. The target of −14.0 LUFS would push its highest sample above full scale.');
  });
  it('a mix: what it measures, and what its target asked for', () => {
    expect(mixLoudnessNote({ lufs: -18.3, loudnessTarget: null, loudnessGainDb: 0 })).toBe('Loudness −18.3 LUFS.');
    expect(mixLoudnessNote({ lufs: null, loudnessTarget: null, loudnessGainDb: 0 })).toBe('');
    expect(mixLoudnessNote({ lufs: null, loudnessTarget: -14, loudnessGainDb: 0 })).toBe('Its loudness could not be measured (it is shorter than 0.4 s or too quiet), so the loudness target did nothing.');
    expect(mixLoudnessNote({ lufs: -14, loudnessTarget: -14, loudnessGainDb: 4.3 })).toBe('Loudness −14.0 LUFS; the target of −14.0 LUFS asked for a gain of +4.3 dB.');
    expect(mixLoudnessNote({ lufs: -15.2, loudnessTarget: -14, loudnessGainDb: 4.3 })).toBe('Loudness −15.2 LUFS; the target of −14.0 LUFS asked for a gain of +4.3 dB.');
    expect(mixLoudnessNote({ lufs: -14, loudnessTarget: -14, loudnessGainDb: 0 })).toBe('Loudness −14.0 LUFS; the target of −14.0 LUFS asked for no change.');
  });
});
