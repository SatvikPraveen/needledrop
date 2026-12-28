#!/usr/bin/env node
/**
 * Stands in for the `demucs` program in tests (the real one needs PyTorch and a
 * model download). It takes the arguments the server passes and writes "stems"
 * that are fixed fractions of the input, so they add back up to it:
 * vocals 0.5, drums 0.25, bass 0.125, other 0.125 (no_vocals 0.5).
 *
 * FAKE_DEMUCS=fail makes it stop with an error; FAKE_DEMUCS=slow makes it wait
 * (to be cancelled); FAKE_DEMUCS=short drops the last frame of every stem.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const value = (flag) => args[args.indexOf(flag) + 1];
const input = args.at(-1);
const model = value('-n');
const two = args.includes('--two-stems');
for (const need of ['-d', '--float32', '--clip-mode', '-o', '--filename']) {
  if (!args.includes(need)) {
    console.error(`fake demucs: missing ${need}`);
    process.exit(2);
  }
}
const mode = process.env.FAKE_DEMUCS ?? '';
if (mode === 'fail') {
  console.error('Traceback (most recent call last):\nRuntimeError: the model could not be loaded');
  process.exit(1);
}
process.stderr.write('  0%|          | 0.0/10.0 [00:00<?, ?seconds/s]\r');
if (mode === 'slow') await new Promise((r) => setTimeout(r, 60_000));
await new Promise((r) => setTimeout(r, 150));
process.stderr.write(' 50%|#####     | 5.0/10.0 [00:01<00:01,  5.0seconds/s]\r');
await new Promise((r) => setTimeout(r, 150));

const wav = readFileSync(input);
const header = wav.subarray(0, 44);
let body = wav.subarray(44);
if (mode === 'short') body = body.subarray(0, body.length - 8);
const samples = new Float32Array(body.buffer.slice(body.byteOffset, body.byteOffset + body.length));
const parts = two ? { vocals: 0.5, no_vocals: 0.5 } : { vocals: 0.5, drums: 0.25, bass: 0.125, other: 0.125 };
const dir = path.join(value('-o'), model);
mkdirSync(dir, { recursive: true });
for (const [stem, share] of Object.entries(parts)) {
  const out = new Float32Array(samples.length);
  for (let i = 0; i < out.length; i++) out[i] = samples[i] * share;
  const head = Buffer.from(header);
  head.writeUInt32LE(36 + out.byteLength, 4);
  head.writeUInt32LE(out.byteLength, 40);
  writeFileSync(path.join(dir, value('--filename').replace('{stem}', stem)), Buffer.concat([head, Buffer.from(out.buffer)]));
}
process.stderr.write('100%|##########| 10.0/10.0 [00:02<00:00,  5.0seconds/s]\n');
