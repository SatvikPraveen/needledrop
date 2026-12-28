/**
 * Separating a source into stems (vocals, drums, bass, other) with Demucs,
 * a neural network run on this machine's processor by the `demucs` program.
 *
 * What is and is not exact here:
 * - The model works at 44,100 Hz stereo. A source in that form is given to it
 *   sample for sample, and frame n of a stem is frame n of the source. Any
 *   other source is first converted by ffmpeg (said in the job: `converted`).
 * - A stem is an estimate made by the model, not samples of the source. The
 *   stems are written as 32-bit float without rescaling or clipping
 *   (`--clip-mode none`), and how far their sum is from what the model was
 *   given is measured and reported (`residualDb`), not assumed.
 * - Each stem has exactly as many frames as what the model was given; a run
 *   that gives anything else fails.
 *
 * Measured with Demucs 4.1.0 (htdemucs) on an Apple M-series processor: about
 * 5 s of audio per second after a few seconds of start-up (a 10.6 minute film
 * soundtrack: 119 s, and its stems added back up 26 dB below it). How closely the
 * stems add back up depends on the material: for the full-band pseudo-random
 * test signal (nothing like music) what was left was 20 dB below the signal.
 */
import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { MAX_STEM_SECONDS, STEM_CHOICES, STEM_INSTALL, STEM_MODEL, STEM_NAMES, STEM_RATE, type SourceInfo, type StemChoice, type StemJob } from '../shared/protocol.ts';
import { lastLine, run } from './run.ts';
import { Store, UserError } from './store.ts';
import type { Tools } from './tools.ts';

/** The header of a 32-bit float WAV file holding `bytes` of samples. */
export function floatWavHeader(bytes: number, rate: number, channels: number): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(36 + bytes, 4);
  h.write('WAVEfmt ', 8, 'ascii');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(3, 20); // IEEE float
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * channels * 4, 28);
  h.writeUInt16LE(channels * 4, 32);
  h.writeUInt16LE(32, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(bytes, 40);
  return h;
}

/** Progress of the model from a line of its output ("  42%|████  | ..."), or null. */
export function stemProgress(line: string): number | null {
  const m = /(?:^|\s)(\d{1,3})%\|/.exec(line);
  if (!m) return null;
  const p = Number(m[1]) / 100;
  return p >= 0 && p <= 1 ? p : null;
}

/**
 * Level of (sum of `parts` - `whole`) relative to `whole`, in dB, over raw float files of equal
 * length. Null when `whole` is silence; -Infinity when the parts add up to it exactly.
 */
export async function residualDb(whole: string, parts: readonly string[]): Promise<number | null> {
  const files = await Promise.all([whole, ...parts].map((f) => open(f, 'r')));
  try {
    const size = (await files[0]!.stat()).size;
    const CHUNK = 1 << 20;
    const bufs = files.map(() => Buffer.alloc(CHUNK));
    let err = 0;
    let sig = 0;
    for (let at = 0; at < size; at += CHUNK) {
      const n = Math.min(CHUNK, size - at);
      await Promise.all(files.map((f, i) => f.read(bufs[i]!, 0, n, at)));
      const views = bufs.map((b) => new Float32Array(b.buffer, b.byteOffset, n >> 2));
      const w = views[0]!;
      for (let i = 0; i < w.length; i++) {
        let sum = 0;
        for (let p = 1; p < views.length; p++) sum += views[p]![i]!;
        const d = sum - w[i]!;
        err += d * d;
        sig += w[i]! * w[i]!;
      }
      // Let other requests run between chunks.
      await new Promise((r) => setImmediate(r));
    }
    if (sig === 0) return null;
    return 10 * Math.log10(err / sig);
  } finally {
    await Promise.all(files.map((f) => f.close()));
  }
}

interface Running {
  job: StemJob;
  abort: AbortController;
  done: Promise<void>;
}

export class Stems {
  private readonly dir: string;
  private readonly jobs = new Map<string, Running>();
  private readonly store: Store;
  private readonly tools: Tools;

  constructor(dataDir: string, store: Store, tools: Tools) {
    this.dir = path.join(dataDir, 'stems');
    this.store = store;
    this.tools = tools;
  }

  /** Work folders of separations that a stopped server left behind are removed. */
  async load(): Promise<void> {
    await rm(this.dir, { recursive: true, force: true });
    await mkdir(this.dir, { recursive: true });
  }

  get(id: string): StemJob {
    const r = this.jobs.get(id);
    if (!r) throw new UserError('No such separation.', 404);
    return r.job;
  }

  /** The separation that is running or was last finished, or null. */
  current(): StemJob | null {
    return [...this.jobs.values()].at(-1)?.job ?? null;
  }

  /** Start separating a source. Returns at once; the job reports the rest. One runs at a time. */
  async start(sourceId: string, body: unknown): Promise<StemJob> {
    if (!this.tools.demucs) throw new UserError(`Demucs is not installed, so sources cannot be separated. Install it with: ${STEM_INSTALL}`, 501);
    const choice = (body as { choice?: unknown } | null)?.choice ?? 'all';
    if (typeof choice !== 'string' || !Object.hasOwn(STEM_CHOICES, choice)) throw new UserError(`The choice must be one of: ${Object.keys(STEM_CHOICES).join(', ')}.`);
    const { info, media } = await this.store.ready(sourceId);
    if (info.frames > MAX_STEM_SECONDS * media.sampleRate) throw new UserError(`A source can be separated up to ${MAX_STEM_SECONDS / 60} minutes long; this one is ${Math.round(info.frames / media.sampleRate / 60)} minutes.`, 413);
    for (const r of this.jobs.values()) {
      if (r.job.state !== 'done' && r.job.state !== 'error') throw new UserError('A separation is already running. Wait for it, or cancel it.', 409);
    }
    const job: StemJob = {
      id: randomBytes(6).toString('hex'),
      sourceId,
      choice: choice as StemChoice,
      state: 'preparing',
      progress: null,
      error: null,
      sources: [],
      residualDb: null,
      sumExact: false,
      converted: media.sampleRate !== STEM_RATE || media.channels !== 2,
      seconds: null,
    };
    const abort = new AbortController();
    const running: Running = { job, abort, done: Promise.resolve() };
    // Finished jobs are forgotten once a new one starts: the page has read them by then.
    this.jobs.clear();
    this.jobs.set(job.id, running);
    running.done = this.work(running, info).catch(() => {});
    return job;
  }

  /** Stop a separation. Stems that were already loaded as sources are removed again. */
  async cancel(id: string): Promise<void> {
    const r = this.jobs.get(id);
    if (!r) throw new UserError('No such separation.', 404);
    r.abort.abort();
    await r.done;
    this.jobs.delete(id);
  }

  async close(): Promise<void> {
    for (const r of this.jobs.values()) r.abort.abort();
    await Promise.all([...this.jobs.values()].map((r) => r.done));
  }

  private async work(running: Running, source: SourceInfo): Promise<void> {
    const { job, abort } = running;
    const { signal } = abort;
    const dir = path.join(this.dir, job.id);
    const made: string[] = [];
    try {
      await mkdir(dir, { recursive: true });
      const media = source.media!;

      // 1. What the model is given: the decoded source as 44,100 Hz stereo float. For a source
      //    already in that form ffmpeg copies the samples (no filter is inserted).
      const raw = path.join(dir, 'in.f32');
      const made1 = await run(
        this.tools.ffmpeg,
        ['-nostdin', '-hide_banner', '-v', 'error', '-f', 'f32le', '-ar', String(media.sampleRate), '-ac', String(media.channels), '-i', path.join(this.store.dirOf(source.id), 'pcm.f32'), '-ar', String(STEM_RATE), '-ac', '2', '-c:a', 'pcm_f32le', '-f', 'f32le', '-y', raw],
        { signal },
      );
      if (made1.code !== 0) throw new UserError(`ffmpeg could not prepare the source: ${lastLine(made1.stderr)}`);
      const bytes = (await stat(raw)).size;
      const frames = bytes / 8;
      if (!job.converted && frames !== source.frames) throw new Error(`prepared ${frames} frames of ${source.frames}`);
      const wav = path.join(dir, 'in.wav');
      const out = createWriteStream(wav);
      out.write(floatWavHeader(bytes, STEM_RATE, 2));
      await pipeline(createReadStream(raw), out, { signal });

      // 2. The model, on the processor. Float output, never rescaled or clipped.
      job.state = 'separating';
      job.progress = 0;
      const began = Date.now();
      const stems = STEM_CHOICES[job.choice].stems;
      const args = ['-d', 'cpu', '-n', STEM_MODEL, '--float32', '--clip-mode', 'none', '-o', path.join(dir, 'out'), '--filename', '{stem}.wav'];
      if (job.choice === 'vocals') args.push('--two-stems', 'vocals');
      const ran = await run(this.tools.demucs!, [...args, wav], {
        signal,
        onStderrLine: (line) => {
          const p = stemProgress(line);
          if (p !== null) job.progress = p;
        },
      });
      if (ran.code !== 0) throw new UserError(`Demucs stopped: ${lastLine(ran.stderr.replace(/\r/g, '\n')) || `exit code ${ran.code}`}`);
      job.seconds = (Date.now() - began) / 1000;

      // 3. Each stem becomes a source, with the source's beat grid at the stem's rate.
      job.state = 'loading';
      job.progress = null;
      for (const stem of stems) {
        signal.throwIfAborted();
        const file = path.join(dir, 'out', STEM_MODEL, `${stem}.wav`);
        if (!(await stat(file).catch(() => null))) throw new UserError(`Demucs did not write the ${STEM_NAMES[stem]} stem.`);
        let info = await this.store.addLocal(file, { kind: 'stem', of: source.title, stem, model: STEM_MODEL }, `${source.title} (${STEM_NAMES[stem]})`, source.uploader);
        made.push(info.id);
        if (info.frames !== frames || info.media?.sampleRate !== STEM_RATE || info.media.channels !== 2) {
          throw new UserError(`The ${STEM_NAMES[stem]} stem came back as ${info.frames} frames at ${info.media?.sampleRate} Hz; ${frames} at ${STEM_RATE} Hz were given.`);
        }
        if (source.grid) {
          const anchor = Math.min(frames - 1, Math.round((source.grid.anchor * STEM_RATE) / media.sampleRate));
          info = await this.store.setGrid(info.id, { ...source.grid, anchor }).catch(() => info);
        }
        job.sources.push(info);
      }

      // 4. How far the stems are from adding back up to what the model was given.
      const left = await residualDb(raw, made.map((id) => path.join(this.store.dirOf(id), 'pcm.f32')));
      job.sumExact = left === -Infinity;
      job.residualDb = left !== null && Number.isFinite(left) ? left : null;
      signal.throwIfAborted();
      job.state = 'done';
    } catch (err) {
      for (const id of made) await this.store.remove(id).catch(() => {});
      job.sources = [];
      job.state = 'error';
      job.progress = null;
      job.error = signal.aborted ? 'Cancelled.' : err instanceof UserError ? err.message : `Unexpected failure: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
