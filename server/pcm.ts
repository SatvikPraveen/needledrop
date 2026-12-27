/**
 * Access to a decoded source.
 *
 * `pcm.f32` holds the whole source as interleaved 32-bit float samples, little
 * endian, at the source's own sample rate. Frame n of a source with C channels
 * starts at byte n * C * 4, so cutting a range is a byte-offset read: no
 * decoder is involved, and no seek can land early or late.
 *
 * `peaks.f32` is an index for drawing: for each block of PEAK_BLOCK frames, the
 * lowest and the highest sample over all channels.
 */
import { open, type FileHandle } from 'node:fs/promises';
import { PEAK_BLOCK } from '../shared/protocol.ts';

const BYTES = 4;

/** Read `count` floats starting at float index `pos`. Returns fewer at the end of the file. */
async function readFloats(fh: FileHandle, pos: number, count: number): Promise<Float32Array> {
  const out = new Float32Array(count);
  const buf = Buffer.from(out.buffer);
  let got = 0;
  while (got < buf.length) {
    const { bytesRead } = await fh.read(buf, got, buf.length - got, pos * BYTES + got);
    if (bytesRead === 0) break;
    got += bytesRead;
  }
  return got === buf.length ? out : out.subarray(0, Math.floor(got / BYTES));
}

/** Frames [start, start + count) as interleaved floats. */
export function readFrames(fh: FileHandle, channels: number, start: number, count: number): Promise<Float32Array> {
  return readFloats(fh, start * channels, count * channels);
}

/** Build the drawing index for a decoded file. Streams: memory use does not grow with the file. */
export async function writePeaks(pcmPath: string, peaksPath: string, channels: number, frames: number, onProgress: (p: number) => void): Promise<void> {
  const blocks = Math.ceil(frames / PEAK_BLOCK);
  const peaks = new Float32Array(blocks * 2);
  const chunkBlocks = 2048;
  const src = await open(pcmPath, 'r');
  try {
    for (let b = 0; b < blocks; b += chunkBlocks) {
      const firstFrame = b * PEAK_BLOCK;
      const n = Math.min(chunkBlocks * PEAK_BLOCK, frames - firstFrame);
      const data = await readFrames(src, channels, firstFrame, n);
      const got = Math.floor(data.length / channels);
      for (let i = 0; i * PEAK_BLOCK < got; i++) {
        let lo = Infinity;
        let hi = -Infinity;
        const end = Math.min((i + 1) * PEAK_BLOCK, got) * channels;
        for (let k = i * PEAK_BLOCK * channels; k < end; k++) {
          const v = data[k]!;
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
        peaks[(b + i) * 2] = lo;
        peaks[(b + i) * 2 + 1] = hi;
      }
      onProgress(Math.min(1, (b + chunkBlocks) / blocks));
    }
  } finally {
    await src.close();
  }
  const dst = await open(peaksPath, 'w');
  try {
    await dst.write(Buffer.from(peaks.buffer));
  } finally {
    await dst.close();
  }
}

/**
 * Lowest and highest sample in each of `buckets` equal slices of [start, end).
 * Bucket i covers frames start + floor(i * span / buckets) up to, not
 * including, start + floor((i + 1) * span / buckets).
 *
 * Wide slices are answered from the index, whose blocks are PEAK_BLOCK frames:
 * a bucket then also includes the rest of the blocks it touches. Slices
 * narrower than two blocks are read from the samples themselves and are exact.
 */
export async function peaksFor(pcm: FileHandle, peaks: FileHandle, channels: number, start: number, end: number, buckets: number): Promise<Float32Array> {
  const span = end - start;
  const out = new Float32Array(buckets * 2);
  if (span / buckets >= PEAK_BLOCK * 2) {
    const b0 = Math.floor(start / PEAK_BLOCK);
    const b1 = Math.ceil(end / PEAK_BLOCK);
    const idx = await readFloats(peaks, b0 * 2, (b1 - b0) * 2);
    const have = idx.length / 2;
    for (let i = 0; i < buckets; i++) {
      const f0 = start + Math.floor((i * span) / buckets);
      const f1 = start + Math.floor(((i + 1) * span) / buckets);
      let lo = Infinity;
      let hi = -Infinity;
      const last = Math.min(Math.ceil(f1 / PEAK_BLOCK) - b0, have);
      for (let b = Math.floor(f0 / PEAK_BLOCK) - b0; b < last; b++) {
        const l = idx[b * 2]!;
        const h = idx[b * 2 + 1]!;
        if (l < lo) lo = l;
        if (h > hi) hi = h;
      }
      out[i * 2] = lo === Infinity ? 0 : lo;
      out[i * 2 + 1] = hi === -Infinity ? 0 : hi;
    }
    return out;
  }
  const data = await readFrames(pcm, channels, start, span);
  for (let i = 0; i < buckets; i++) {
    const f0 = Math.floor((i * span) / buckets);
    const f1 = Math.max(f0 + 1, Math.floor(((i + 1) * span) / buckets));
    let lo = Infinity;
    let hi = -Infinity;
    const stop = Math.min(f1 * channels, data.length);
    for (let k = f0 * channels; k < stop; k++) {
      const v = data[k]!;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    out[i * 2] = lo === Infinity ? 0 : lo;
    out[i * 2 + 1] = hi === -Infinity ? 0 : hi;
  }
  return out;
}

export const WAV_HEADER_BYTES = 44;

/** Header of a 16-bit PCM WAV file holding `frames` frames. */
export function wav16Header(sampleRate: number, channels: number, frames: number): Buffer {
  const dataBytes = frames * channels * 2;
  const h = Buffer.alloc(WAV_HEADER_BYTES);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(36 + dataBytes, 4);
  h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * channels * 2, 28);
  h.writeUInt16LE(channels * 2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(dataBytes, 40);
  return h;
}

/** Largest source, in samples over all channels, whose 16-bit WAV view fits the format's 4 GiB limit. */
export const WAV16_MAX_SAMPLES = Math.floor((0xffffffff - 36) / 2);

/** Float samples to 16-bit, the way ffmpeg converts them: scale by 32768, round, clip. */
export function floatTo16(data: Float32Array): Buffer {
  const out = Buffer.allocUnsafe(data.length * 2);
  for (let i = 0; i < data.length; i++) {
    const v = Math.round(data[i]! * 32768);
    out.writeInt16LE(v > 32767 ? 32767 : v < -32768 ? -32768 : v || 0, i * 2);
  }
  return out;
}

/**
 * Bytes [from, to] (inclusive) of the 16-bit WAV view of a source, in pieces.
 * The view is never stored: each piece is converted from the float file.
 */
export async function* wav16Bytes(pcm: FileHandle, sampleRate: number, channels: number, frames: number, from: number, to: number): AsyncGenerator<Buffer> {
  let pos = from;
  if (pos < WAV_HEADER_BYTES) {
    const head = wav16Header(sampleRate, channels, frames).subarray(pos, Math.min(WAV_HEADER_BYTES, to + 1));
    yield head;
    pos += head.length;
  }
  const chunkSamples = 1 << 16;
  while (pos <= to) {
    const dataPos = pos - WAV_HEADER_BYTES;
    const firstSample = Math.floor(dataPos / 2);
    const lastSample = Math.min(Math.floor((to - WAV_HEADER_BYTES) / 2), firstSample + chunkSamples - 1);
    const floats = await readFloats(pcm, firstSample, lastSample - firstSample + 1);
    if (floats.length === 0) return;
    const bytes = floatTo16(floats);
    const skip = dataPos - firstSample * 2;
    const piece = bytes.subarray(skip, Math.min(bytes.length, to - WAV_HEADER_BYTES - firstSample * 2 + 1));
    yield piece;
    pos += piece.length;
  }
}
