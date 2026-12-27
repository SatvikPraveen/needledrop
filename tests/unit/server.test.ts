import { describe, expect, it } from 'vitest';
import { encoderArgs, fadeGain, outputRate, safeFileName, validateRequest } from '../../server/export.ts';
import { parseRange } from '../../server/http.ts';
import { floatTo16, wav16Header } from '../../server/pcm.ts';
import { isPlaylist } from '../../server/store.ts';
import { ffmpegNote } from '../../server/tools.ts';

describe('parseRange', () => {
  it('reads the forms players send', () => {
    expect(parseRange(undefined, 100)).toBeNull();
    expect(parseRange('bytes=0-', 100)).toEqual({ from: 0, to: 99 });
    expect(parseRange('bytes=10-19', 100)).toEqual({ from: 10, to: 19 });
    expect(parseRange('bytes=90-500', 100)).toEqual({ from: 90, to: 99 });
    expect(parseRange('bytes=-10', 100)).toEqual({ from: 90, to: 99 });
    expect(parseRange('bytes=100-', 100)).toBe('unsatisfiable');
    expect(parseRange('bytes=5-2', 100)).toBe('unsatisfiable');
    expect(parseRange('items=0-1', 100)).toBeNull();
  });
});

describe('ffmpeg version', () => {
  it('notes a version older than the tested one, and only then', () => {
    expect(ffmpegNote('9.1')).toBeNull();
    expect(ffmpegNote('n9.1')).toBeNull();
    expect(ffmpegNote('10.0')).toBeNull();
    expect(ffmpegNote('N-118000-gabcdef')).toBeNull();
    expect(ffmpegNote('8.0.1-3ubuntu2')).toContain('This is ffmpeg 8.0.1-3ubuntu2');
    expect(ffmpegNote('6.1.1')).toContain('brew upgrade ffmpeg');
  });
});

describe('isPlaylist', () => {
  it.each(['#EXTM3U\n#EXTINF:1,\n/etc/passwd\n', '\uFEFF#EXTM3U\n', '  \nffconcat version 1.0\nfile /etc/passwd\n', '[playlist]\nFile1=x', '<?xml version="1.0"?>\n<MPD xmlns="urn:mpeg:dash:schema:mpd:2011">', '<smil>', '<ASX version="3.0">', 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\n'])('refuses %j', (text) => {
    expect(isPlaylist(Buffer.from(text))).toBe(true);
  });
  it('lets audio through', () => {
    expect(isPlaylist(Buffer.from('RIFF\u0000\u0000\u0000\u0000WAVEfmt '))).toBe(false);
    expect(isPlaylist(Buffer.from('fLaC'))).toBe(false);
    expect(isPlaylist(Buffer.from('ID3\u0004'))).toBe(false);
    expect(isPlaylist(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))).toBe(false);
    expect(isPlaylist(Buffer.alloc(0))).toBe(false);
  });
});

describe('WAV view', () => {
  it('writes a canonical 44-byte header', () => {
    const h = wav16Header(44100, 2, 1000);
    expect(h.length).toBe(44);
    expect(h.toString('ascii', 0, 4)).toBe('RIFF');
    expect(h.readUInt32LE(4)).toBe(36 + 4000);
    expect(h.readUInt16LE(22)).toBe(2);
    expect(h.readUInt32LE(24)).toBe(44100);
    expect(h.readUInt32LE(28)).toBe(176400);
    expect(h.readUInt16LE(32)).toBe(4);
    expect(h.readUInt32LE(40)).toBe(4000);
  });

  it('converts floats to 16-bit with clipping', () => {
    const b = floatTo16(new Float32Array([0, 1, -1, 0.5, 2, -2, NaN, 1 / 32768]));
    expect([...new Int16Array(b.buffer, b.byteOffset, 8)]).toEqual([0, 32767, -32768, 16384, 32767, -32768, 0, 1]);
  });
});

describe('export requests', () => {
  const ok = { start: 10, end: 20, format: 'wav', quality: '24', name: 'a' };
  it('accepts a range inside the source', () => {
    expect(validateRequest(ok, 20)).toMatchObject({ start: 10, end: 20, fadeInMs: 0, fadeOutMs: 0 });
  });
  it.each([
    { ...ok, end: 21 },
    { ...ok, start: 20 },
    { ...ok, start: -1 },
    { ...ok, start: 1.5 },
    { ...ok, format: 'exe' },
    { ...ok, format: 'constructor' },
    { ...ok, quality: '999' },
    { ...ok, fadeInMs: -1 },
    null,
  ])('rejects %j', (body) => {
    expect(() => validateRequest(body, 20)).toThrow();
  });

  it('cleans file names', () => {
    expect(safeFileName('a/b\\c:d*e?"f<g>h|i')).toBe('a b c d e f g h i');
    expect(safeFileName('../../etc/passwd')).toBe('etc passwd');
    expect(safeFileName('  ..hidden.  ')).toBe('hidden');
    expect(safeFileName('\u0000')).toBe('sample');
    expect(safeFileName('Señor – 3:10')).toBe('Señor – 3 10');
  });

  it('chooses a sample rate the encoder accepts', () => {
    expect(outputRate('wav', 96000)).toBe(96000);
    expect(outputRate('opus', 44100)).toBe(48000);
    expect(outputRate('mp3', 44100)).toBe(44100);
    expect(outputRate('mp3', 96000)).toBe(48000);
    expect(outputRate('mp3', 88200)).toBe(48000);
    expect(outputRate('m4a', 192000)).toBe(96000);
  });

  it('builds encoder arguments', () => {
    expect(encoderArgs('wav', 'f32')).toContain('pcm_f32le');
    expect(encoderArgs('mp3', 'v0')).toEqual(['-c:a', 'libmp3lame', '-q:a', '0', '-f', 'mp3']);
  });

  it('fades from silence to full', () => {
    expect(fadeGain(0, 100)).toBe(0);
    expect(fadeGain(50, 100)).toBeCloseTo(0.5, 12);
    expect(fadeGain(100, 100)).toBe(1);
  });
});
