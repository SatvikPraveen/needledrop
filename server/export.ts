/**
 * Cutting and encoding a sample, then checking the written file.
 *
 * The cut itself is a read of frames [start, end) from the decoded file.
 * Fades, if asked for, are applied to those floats. The result is written to
 * a temporary float file, encoded by ffmpeg from that file, and then the
 * encoded file is decoded again and compared with the temporary file.
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { FORMATS, LOUDNESS_MAX, LOUDNESS_MIN, type ExportRequest, type ExportResult, type ExportVerification, type FormatId, type LoudnessReport, type MediaFacts } from '../shared/protocol.ts';
import { fadeAt, fadeGain, fitFades } from '../shared/mix.ts';
import { msToFrames } from '../shared/time.ts';
import { gainToTarget, measureLoudness, scaleFile } from './loudness.ts';
import { readFrames } from './pcm.ts';
import { lastLine, run } from './run.ts';
import { UserError } from './store.ts';
import type { Tools } from './tools.ts';

/** Sample rates the MP3 encoder accepts. */
const MP3_RATES = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000];

/** The sample rate of the written file for a format and a source rate. */
export function outputRate(format: FormatId, sourceRate: number): number {
  if (format === 'opus') return 48000;
  if (format === 'mp3' && !MP3_RATES.includes(sourceRate)) return sourceRate > 48000 ? 48000 : 44100;
  if (format === 'm4a' && sourceRate > 96000) return 96000;
  return sourceRate;
}

/** ffmpeg's encoder arguments for a format and quality. */
export function encoderArgs(format: FormatId, quality: string): string[] {
  switch (format) {
    case 'wav':
      return ['-c:a', quality === 'f32' ? 'pcm_f32le' : quality === '16' ? 'pcm_s16le' : 'pcm_s24le', '-f', 'wav'];
    case 'flac':
      return quality === '16'
        ? ['-c:a', 'flac', '-sample_fmt', 's16', '-f', 'flac']
        : ['-c:a', 'flac', '-sample_fmt', 's32', '-bits_per_raw_sample', '24', '-f', 'flac'];
    case 'mp3':
      return quality === 'v0' ? ['-c:a', 'libmp3lame', '-q:a', '0', '-f', 'mp3'] : ['-c:a', 'libmp3lame', '-b:a', `${quality}k`, '-f', 'mp3'];
    case 'm4a':
      return ['-c:a', 'aac', '-b:a', `${quality}k`, '-movflags', '+faststart', '-f', 'ipod'];
    case 'opus':
      return ['-c:a', 'libopus', '-b:a', `${quality}k`, '-f', 'opus'];
  }
}

export { fadeGain };

/** Characters that cannot be in a file name on macOS, Windows or Linux are replaced. */
export function safeFileName(name: string): string {
  const cleaned = name
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[. ]+/, '')
    .replace(/[. ]+$/, '');
  return cleaned.slice(0, 120).trim() || 'sample';
}

/** A loudness target as sent by the page: absent or null for none. */
export function loudnessTargetOf(v: unknown): number | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'number' || !(v >= LOUDNESS_MIN && v <= LOUDNESS_MAX)) throw new UserError(`A loudness target must be between ${LOUDNESS_MIN} and ${LOUDNESS_MAX} LUFS.`);
  return v;
}

export function validateRequest(body: unknown, frames: number): ExportRequest {
  const b = (body ?? {}) as Record<string, unknown>;
  const int = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) ? v : NaN);
  const start = int(b['start']);
  const end = int(b['end']);
  if (!(start >= 0) || !(end > start) || !(end <= frames)) {
    throw new UserError(`The range must satisfy 0 <= start < end <= ${frames} (in frames).`);
  }
  const format = b['format'] as FormatId;
  const spec = Object.hasOwn(FORMATS, format) ? FORMATS[format] : null;
  if (!spec) throw new UserError('Unknown format.');
  const quality = typeof b['quality'] === 'string' ? b['quality'] : spec.defaultQuality;
  if (!spec.qualities.some((q) => q.id === quality)) throw new UserError('Unknown quality for this format.');
  const ms = (v: unknown) => (v === undefined ? 0 : typeof v === 'number' && v >= 0 && v <= 600_000 ? v : NaN);
  const fadeInMs = ms(b['fadeInMs']);
  const fadeOutMs = ms(b['fadeOutMs']);
  if (Number.isNaN(fadeInMs) || Number.isNaN(fadeOutMs)) throw new UserError('A fade must be between 0 and 600000 ms.');
  const loudnessTarget = loudnessTargetOf(b['loudnessTarget']);
  return { start, end, format, quality, fadeInMs, fadeOutMs, name: safeFileName(typeof b['name'] === 'string' ? b['name'] : 'sample'), loudnessTarget };
}

/**
 * Write frames [start, end) with fades applied to `dest` as raw floats.
 * Returns the fade lengths used, in frames: each is cut to fit when the two
 * together are longer than the sample.
 */
async function writeCut(pcm: FileHandle, channels: number, sampleRate: number, req: ExportRequest, dest: string): Promise<{ fadeIn: number; fadeOut: number; peak: number }> {
  let peak = 0;
  const total = req.end - req.start;
  const { fadeIn, fadeOut } = fitFades(total, msToFrames(req.fadeInMs, sampleRate), msToFrames(req.fadeOutMs, sampleRate));
  const out = await open(dest, 'w');
  try {
    const chunk = 1 << 16;
    for (let at = 0; at < total; at += chunk) {
      const n = Math.min(chunk, total - at);
      const data = await readFrames(pcm, channels, req.start + at, n);
      if (data.length !== n * channels) throw new Error('The decoded file is shorter than its recorded length.');
      const fadeOutFrom = total - fadeOut;
      if (at < fadeIn || at + n > fadeOutFrom) {
        for (let i = 0; i < n; i++) {
          const g = fadeAt(at + i, total, fadeIn, fadeOut);
          if (g !== 1) for (let c = 0; c < channels; c++) data[i * channels + c]! *= g;
        }
      }
      for (let i = 0; i < data.length; i++) {
        const a = Math.abs(data[i]!);
        if (a > peak) peak = a;
      }
      await out.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    }
  } finally {
    await out.close();
  }
  return { fadeIn, fadeOut, peak };
}

/** Decode `file` and compare it, sample by sample, with the floats in `reference`. */
async function verify(tools: Tools, file: string, reference: string, inputFrames: number, sourceRate: number, channels: number, signal: AbortSignal): Promise<ExportVerification> {
  const probed = await run(tools.ffprobe, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=sample_rate,channels', '-of', 'json', file], { signal, captureStdout: true });
  const s = (JSON.parse(probed.stdout) as { streams?: { sample_rate?: string; channels?: number }[] }).streams?.[0];
  const sampleRate = Number(s?.sample_rate);
  const outChannels = s?.channels ?? 0;
  if (probed.code !== 0 || !(sampleRate > 0) || !(outChannels > 0)) throw new Error('The written file could not be read back.');
  const comparable = sampleRate === sourceRate && outChannels === channels;

  const child = spawn(tools.ffmpeg, ['-nostdin', '-v', 'error', '-i', file, '-map', '0:a:0', '-c:a', 'pcm_f32le', '-f', 'f32le', 'pipe:1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    signal,
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (c: string) => (stderr = (stderr + c).slice(-2000)));
  const closed = new Promise<number>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? -1));
  });

  const ref = await open(reference, 'r');
  let decodedFloats = 0;
  let maxAbsDiff = 0;
  let noise = 0;
  let power = 0;
  let identical = true;
  let carry: Buffer = Buffer.alloc(0);
  try {
    for await (const piece of child.stdout as AsyncIterable<Buffer>) {
      const buf = carry.length ? Buffer.concat([carry, piece]) : piece;
      const usable = buf.length - (buf.length % 4);
      carry = buf.subarray(usable);
      if (usable === 0) continue;
      // Copy into aligned memory: a Buffer slice may start at any byte.
      const got = new Float32Array(usable / 4);
      Buffer.from(got.buffer).set(buf.subarray(0, usable));
      if (comparable) {
        const want = new Float32Array(got.length);
        const wantBytes = Buffer.from(want.buffer);
        const { bytesRead } = await ref.read(wantBytes, 0, wantBytes.length, decodedFloats * 4);
        const n = Math.floor(bytesRead / 4);
        for (let i = 0; i < n; i++) {
          const w = want[i]!;
          const g = got[i]!;
          if (identical && !Object.is(w, g) && !(w === g)) identical = false;
          const d = Math.abs(w - g);
          if (d > maxAbsDiff) maxAbsDiff = d;
          noise += d * d;
          power += w * w;
        }
      }
      decodedFloats += got.length;
    }
  } finally {
    await ref.close();
  }
  const code = await closed;
  if (code !== 0) throw new Error(`The written file could not be decoded: ${lastLine(stderr)}`);

  const decodedFrames = Math.floor(decodedFloats / outChannels);
  const expectedFrames = sampleRate === sourceRate ? inputFrames : Math.round((inputFrames * sampleRate) / sourceRate);
  if (comparable && decodedFrames !== inputFrames) identical = false;
  return {
    inputFrames,
    sampleRate,
    channels: outChannels,
    expectedFrames,
    decodedFrames,
    compared: comparable ? { identical, maxAbsDiff, snrDb: identical || noise === 0 || power === 0 ? null : 10 * Math.log10(power / noise) } : null,
  };
}

async function sha256(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** What is given to the encoder: a file of interleaved floats and its shape. */
export interface Reference {
  file: string;
  frames: number;
  sampleRate: number;
  channels: number;
}

/**
 * Encode the floats in `ref.file` to `file`, then decode `file` again and
 * compare it with those floats. Removes `file` when anything fails.
 */
export async function encodeChecked(
  tools: Tools,
  ref: Reference,
  out: { file: string; format: FormatId; quality: string; title: string },
  signal: AbortSignal,
): Promise<{ bytes: number; sha256: string; verification: ExportVerification }> {
  try {
    const rate = outputRate(out.format, ref.sampleRate);
    const encoded = await run(
      tools.ffmpeg,
      [
        '-nostdin', '-hide_banner', '-v', 'error',
        '-f', 'f32le', '-ar', String(ref.sampleRate), '-ac', String(ref.channels), '-i', ref.file,
        '-map_metadata', '-1', '-fflags', '+bitexact',
        '-metadata', `title=${out.title}`,
        ...(rate === ref.sampleRate ? [] : ['-ar', String(rate)]),
        ...encoderArgs(out.format, out.quality),
        '-y', out.file,
      ],
      { signal },
    );
    if (encoded.code !== 0) throw new Error(`ffmpeg could not encode the audio: ${lastLine(encoded.stderr)}`);
    const verification = await verify(tools, out.file, ref.file, ref.frames, ref.sampleRate, ref.channels, signal);
    return { bytes: (await stat(out.file)).size, sha256: await sha256(out.file), verification };
  } catch (err) {
    await rm(out.file, { force: true });
    throw err;
  }
}

export async function exportSample(
  tools: Tools,
  source: { media: MediaFacts; dir: string; pcm: FileHandle; frames: number },
  body: unknown,
  signal: AbortSignal,
): Promise<ExportResult> {
  const req = validateRequest(body, source.frames);
  const { sampleRate, channels } = source.media;
  const spec = FORMATS[req.format];
  const id = randomBytes(6).toString('hex');
  const dir = path.join(source.dir, 'exports');
  const cut = path.join(dir, `${id}.cut.f32`);
  const file = path.join(dir, `${id}.${spec.ext}`);
  try {
    const fades = await writeCut(source.pcm, channels, sampleRate, req, cut);
    const reference = { file: cut, frames: req.end - req.start, sampleRate, channels };
    const loudness: LoudnessReport = { lufs: await measureLoudness(tools, reference, signal), peak: fades.peak, target: req.loudnessTarget, gainDb: 0, limited: false, beforeLufs: null };
    loudness.beforeLufs = loudness.lufs;
    if (req.loudnessTarget !== null && loudness.lufs !== null) {
      const { gain, limited } = gainToTarget(loudness.lufs, req.loudnessTarget, fades.peak);
      loudness.limited = limited;
      if (gain !== 1) {
        // One gain for the whole cut; what it gave is measured again, not assumed.
        loudness.peak = await scaleFile(cut, gain);
        loudness.gainDb = 20 * Math.log10(gain);
        loudness.lufs = await measureLoudness(tools, reference, signal);
      }
    }
    const checked = await encodeChecked(tools, reference, { file, format: req.format, quality: req.quality, title: req.name }, signal);
    const result: ExportResult = {
      id,
      filename: `${req.name}.${spec.ext}`,
      bytes: checked.bytes,
      sha256: checked.sha256,
      format: req.format,
      quality: req.quality,
      start: req.start,
      end: req.end,
      sourceSampleRate: sampleRate,
      sourceChannels: channels,
      fadeInFrames: fades.fadeIn,
      fadeOutFrames: fades.fadeOut,
      loudness,
      verification: checked.verification,
    };
    try {
      await writeFile(path.join(dir, `${id}.json`), JSON.stringify(result));
    } catch (err) {
      await rm(file, { force: true });
      throw err;
    }
    return result;
  } finally {
    await rm(cut, { force: true });
  }
}
