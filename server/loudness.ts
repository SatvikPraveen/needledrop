/**
 * Loudness, as ffmpeg's EBU R128 meter measures it.
 *
 * The meter reports integrated loudness in LUFS to one decimal. It measures in
 * blocks of 0.4 s and ignores blocks below −70 LUFS, so audio shorter than one
 * block, or silent, has no loudness: that is reported as null, never as a number.
 */
import { open } from 'node:fs/promises';
import { PROTECT_PEAK } from '../shared/mix.ts';
import type { Reference } from './export.ts';
import { lastLine, run } from './run.ts';
import type { Tools } from './tools.ts';

/** What the meter prints when there was nothing to measure. */
const FLOOR_LUFS = -70;

/** The integrated loudness in the summary the meter prints, or null when it found nothing to measure. Throws when there is no summary. */
export function parseLoudness(stderr: string): number | null {
  const summary = stderr.lastIndexOf('Summary:');
  const m = summary < 0 ? null : /^\s*I:\s+(-?\d+(?:\.\d+)?|-?inf|nan) LUFS/m.exec(stderr.slice(summary));
  if (!m) throw new Error('The loudness meter gave no result.');
  const lufs = Number(m[1]);
  return Number.isFinite(lufs) && lufs > FLOOR_LUFS ? lufs : null;
}

/** Integrated loudness of a file of interleaved floats, in LUFS; null when it is too short or too quiet to measure. */
export async function measureLoudness(tools: Tools, ref: Reference, signal: AbortSignal): Promise<number | null> {
  const r = await run(
    tools.ffmpeg,
    ['-nostdin', '-hide_banner', '-nostats', '-v', 'info', '-f', 'f32le', '-ar', String(ref.sampleRate), '-ac', String(ref.channels), '-i', ref.file, '-af', 'ebur128=framelog=verbose', '-f', 'null', '-'],
    { signal },
  );
  if (r.code !== 0) throw new Error(`ffmpeg could not measure the loudness: ${lastLine(r.stderr)}`);
  return parseLoudness(r.stderr);
}

/**
 * The gain that takes audio measured at `lufs` with highest sample `peak` to `target`.
 * A gain that would push the highest sample above −0.1 dBFS is held back to what
 * fits, and never below 1: reaching for loudness does not lower audio that is already at full scale.
 */
export function gainToTarget(lufs: number, target: number, peak: number): { gain: number; limited: boolean } {
  const gain = 10 ** ((target - lufs) / 20);
  const most = peak > 0 ? Math.max(1, PROTECT_PEAK / peak) : Infinity;
  return gain > most ? { gain: most, limited: true } : { gain, limited: false };
}

/** Multiply every sample of a float file by `gain`, in place. Returns the highest absolute sample afterwards. */
export async function scaleFile(file: string, gain: number): Promise<number> {
  const fh = await open(file, 'r+');
  let peak = 0;
  try {
    const buf = Buffer.alloc(1 << 18);
    const floats = new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4);
    for (let at = 0; ; ) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, at);
      const n = Math.floor(bytesRead / 4);
      if (n === 0) break;
      for (let i = 0; i < n; i++) {
        const v = floats[i]! * gain;
        floats[i] = v;
        const a = Math.abs(floats[i]!);
        if (a > peak) peak = a;
      }
      await fh.write(buf, 0, n * 4, at);
      at += n * 4;
    }
  } finally {
    await fh.close();
  }
  return peak;
}
