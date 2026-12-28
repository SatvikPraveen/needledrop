import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ExportRequest, ExportResult, SourceInfo } from '../../shared/protocol.ts';
import { startApp, type App } from '../../server/http.ts';
import { run } from '../../server/run.ts';
import { locateTools, type Tools } from '../../server/tools.ts';

export interface Rig {
  app: App;
  tools: Tools;
  tmp: string;
  origin: string;
  close: () => Promise<void>;
}

export async function startRig(extraOrigins: readonly string[] = [], distDir: string | null = null): Promise<Rig> {
  const tools = await locateTools();
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'needledrop-test-'));
  const app = await startApp({
    dataDir: path.join(tmp, 'data'),
    tools,
    limits: { maxSourceSeconds: 600, maxMediaBytes: 512 * 1024 ** 2 },
    port: 0,
    distDir,
    extraOrigins,
    version: 'test',
  });
  return {
    app,
    tools,
    tmp,
    origin: app.url,
    close: async () => {
      await app.close();
      await rm(tmp, { recursive: true, force: true });
    },
  };
}

/**
 * Sample value of the test signal at a frame and channel, as a signed integer of
 * `bits` bits. Consecutive frames differ by a large odd step, so a cut that is
 * off by even one frame, or a swapped channel, cannot compare equal.
 */
export function signal(frame: number, channel: number, bits: 16 | 24): number {
  const range = 2 ** bits;
  const step = bits === 16 ? 7919 : 1_299_709;
  return ((frame * step + channel * 12_345 + 17) % range) - range / 2;
}

/** A PCM WAV file of the test signal. */
export function signalWav(frames: number, sampleRate: number, channels: number, bits: 16 | 24): Buffer {
  const bytes = bits / 8;
  const data = Buffer.alloc(frames * channels * bytes);
  for (let f = 0; f < frames; f++) {
    for (let c = 0; c < channels; c++) data.writeIntLE(signal(f, c, bits), (f * channels + c) * bytes, bytes);
  }
  return wavFile(data, sampleRate, channels, bits);
}

export function wavFile(data: Buffer, sampleRate: number, channels: number, bits: number): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8, 'ascii');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE((sampleRate * channels * bits) / 8, 28);
  h.writeUInt16LE((channels * bits) / 8, 32);
  h.writeUInt16LE(bits, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/** Band-limited noise from a fixed seed, as a 16-bit mono-compatible stereo WAV. Lossy codecs keep it recognisable. */
export function noiseWav(frames: number, sampleRate: number): { wav: Buffer; left: Float32Array } {
  let state = 0x2545f491;
  const rand = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0xffffffff - 0.5;
  };
  const left = new Float32Array(frames);
  const data = Buffer.alloc(frames * 4);
  let lp = 0;
  for (let f = 0; f < frames; f++) {
    lp += 0.25 * (rand() - lp); // gentle low-pass: energy where every codec keeps it
    const v = Math.round(lp * 2.5 * 32767);
    left[f] = v / 32768;
    data.writeInt16LE(v, f * 4);
    data.writeInt16LE(-v, f * 4 + 2);
  }
  return { wav: wavFile(data, sampleRate, 2, 16), left };
}

export async function waitReady(rig: Rig, id: string): Promise<SourceInfo> {
  for (;;) {
    const info = (await (await fetch(`${rig.origin}/api/sources/${id}`)).json()) as SourceInfo;
    if (info.state === 'ready' || info.state === 'error') return info;
    await new Promise((r) => setTimeout(r, 40));
  }
}

export async function upload(rig: Rig, name: string, bytes: Buffer): Promise<SourceInfo> {
  const res = await fetch(`${rig.origin}/api/sources/upload?name=${encodeURIComponent(name)}`, {
    method: 'PUT',
    headers: { origin: rig.origin },
    body: new Uint8Array(bytes),
  });
  if (res.status !== 202) throw new Error(`upload failed: ${res.status} ${await res.text()}`);
  return waitReady(rig, ((await res.json()) as SourceInfo).id);
}

export async function exportOf(rig: Rig, id: string, req: Partial<ExportRequest>): Promise<{ result: ExportResult; file: Buffer }> {
  const res = await fetch(`${rig.origin}/api/sources/${id}/exports`, {
    method: 'POST',
    headers: { origin: rig.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'cut', ...req }),
  });
  if (res.status !== 201) throw new Error(`export failed: ${res.status} ${await res.text()}`);
  const result = (await res.json()) as ExportResult;
  const file = Buffer.from(await (await fetch(`${rig.origin}/api/sources/${id}/exports/${result.id}`)).arrayBuffer());
  return { result, file };
}

/** The data chunk of a canonical WAV file as written by ffmpeg. */
export function wavData(file: Buffer): { fmt: { format: number; channels: number; sampleRate: number; bits: number }; data: Buffer } {
  let at = 12;
  let fmt = { format: 0, channels: 0, sampleRate: 0, bits: 0 };
  while (at + 8 <= file.length) {
    const id = file.toString('ascii', at, at + 4);
    const size = file.readUInt32LE(at + 4);
    if (id === 'fmt ') fmt = { format: file.readUInt16LE(at + 8), channels: file.readUInt16LE(at + 10), sampleRate: file.readUInt32LE(at + 12), bits: file.readUInt16LE(at + 22) };
    if (id === 'data') return { fmt, data: file.subarray(at + 8, at + 8 + size) };
    at += 8 + size + (size % 2);
  }
  throw new Error('no data chunk');
}

/** Decode any audio file to raw little-endian samples with ffmpeg, independently of the server. */
export async function decodeWith(rig: Rig, file: Buffer, ext: string, codec: 'pcm_s16le' | 'pcm_s24le' | 'pcm_f32le'): Promise<Buffer> {
  const src = path.join(rig.tmp, `decode-${Math.random().toString(36).slice(2)}.${ext}`);
  await writeFile(src, file);
  const out = `${src}.raw`;
  const fmt = codec === 'pcm_s16le' ? 's16le' : codec === 'pcm_s24le' ? 's24le' : 'f32le';
  const r = await run(rig.tools.ffmpeg, ['-v', 'error', '-i', src, '-c:a', codec, '-f', fmt, '-y', out]);
  if (r.code !== 0) throw new Error(r.stderr);
  return readFile(out);
}

/** Encode a WAV into another container/codec with ffmpeg. */
export async function transcode(rig: Rig, wav: Buffer, outName: string, args: string[], inputArgs: string[] = []): Promise<Buffer> {
  const src = path.join(rig.tmp, `src-${Math.random().toString(36).slice(2)}.wav`);
  await writeFile(src, wav);
  const out = path.join(rig.tmp, outName);
  const r = await run(rig.tools.ffmpeg, ['-v', 'error', ...inputArgs, '-i', src, ...args, '-y', out]);
  if (r.code !== 0) throw new Error(r.stderr);
  return readFile(out);
}

export async function pcm(rig: Rig, id: string, start: number, end: number): Promise<Float32Array> {
  const res = await fetch(`${rig.origin}/api/sources/${id}/pcm?start=${start}&end=${end}`);
  if (!res.ok) throw new Error(await res.text());
  return new Float32Array(await res.arrayBuffer());
}

/**
 * A mono 16-bit file of `seconds` holding a click (a short burst of decaying noise) every beat at
 * `bpm`, the first at frame `first`, over very quiet noise.
 */
export function clickWav(sampleRate: number, seconds: number, bpm: number, first: number): Buffer {
  const frames = Math.round(sampleRate * seconds);
  const out = new Float32Array(frames);
  // mulberry32: a small generator without a short cycle.
  let seed = 2026;
  const rand = () => {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2147483648 - 1;
  };
  for (let i = 0; i < frames; i++) out[i] = 0.005 * rand();
  const period = (sampleRate * 60) / bpm;
  for (let k = 0; ; k++) {
    const at = Math.round(first + k * period);
    if (at >= frames) break;
    for (let i = 0; i < 400 && at + i < frames; i++) out[at + i]! += 0.8 * rand() * Math.exp(-i / 60);
  }
  const data = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i++) data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, out[i]!)) * 32767), i * 2);
  return wavFile(data, sampleRate, 1, 16);
}
