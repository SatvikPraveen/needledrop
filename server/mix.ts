/**
 * Mixing: summing clips of loaded sources on one timeline, then encoding and
 * checking the result like any other export.
 *
 * The mix is computed here, not by an ffmpeg filter graph, so that what is
 * summed is known frame by frame: each output sample is the sum, in double
 * precision, of (source sample x clip gain x fade gain x pan x mix gain) over the
 * clips that cover that frame, rounded once to a 32-bit float. A mix of one
 * clip at 0 dB without fades is therefore the cut itself, bit for bit.
 *
 * A clip is changed before it is summed in three cases only, each reported:
 * its source has another sample rate than the mix (ffmpeg resamples it), its
 * pitch is shifted (ffmpeg resamples it from a shifted rate), or its speed is
 * changed (time-stretched in `stretch.ts`). Such a clip is no longer exact to
 * its source; every other clip is.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { cleanName, FORMATS, MAX_NAME_LENGTH, type FormatId } from '../shared/protocol.ts';
import {
  clipFrames,
  dbToGain,
  EMPTY_MIX,
  fadeAt,
  fitFades,
  GAIN_MAX_DB,
  GAIN_MIN_DB,
  MAX_FADE_MS,
  MAX_MIX_CLIPS,
  MAX_MIX_SECONDS,
  MAX_SAVED_MIXES,
  MAX_STRETCH_SECONDS,
  mixLength,
  PAN_MAX,
  panGains,
  PITCH_MAX,
  pitchedRate,
  SPEED_MAX,
  SPEED_MIN,
  PROTECT_PEAK,
  type ClipLoudness,
  type MixClip,
  type MixClipReport,
  type MixDoc,
  type MixExportRequest,
  type MixExportResult,
  type MixRender,
  type SavedMix,
} from '../shared/mix.ts';
import { msToFrames } from '../shared/time.ts';
import { encodeChecked, loudnessTargetOf, safeFileName } from './export.ts';
import { BPM_MAX, BPM_MIN } from '../shared/beats.ts';
import { measureLoudness } from './loudness.ts';
import { stretch } from './stretch.ts';
import { readFrames } from './pcm.ts';
import { lastLine, run } from './run.ts';
import { UserError, type Store } from './store.ts';
import type { Tools } from './tools.ts';

/** Rendered mixes kept on disk; older ones are removed when a new one is written. */
export const KEPT_MIX_EXPORTS = 20;

const CHUNK = 1 << 15;

function num(v: unknown, lo: number, hi: number): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : NaN;
}

function int(v: unknown): number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : NaN;
}

/**
 * Check a mix document against the loaded sources and return a clean copy.
 * Nothing is repaired silently: a document that does not hold is refused with the reason.
 */
export function validateMix(body: unknown, store: Store): MixDoc {
  const b = (body ?? {}) as Record<string, unknown>;
  if (!Array.isArray(b['clips'])) throw new UserError('A mix needs a list of clips.');
  if (b['clips'].length > MAX_MIX_CLIPS) throw new UserError(`A mix holds at most ${MAX_MIX_CLIPS} clips.`);
  const masterGainDb = b['masterGainDb'] === undefined ? 0 : num(b['masterGainDb'], GAIN_MIN_DB, GAIN_MAX_DB);
  if (Number.isNaN(masterGainDb)) throw new UserError(`The mix gain must be between ${GAIN_MIN_DB} and +${GAIN_MAX_DB} dB.`);
  const avoidClipping = b['avoidClipping'] === undefined ? true : b['avoidClipping'];
  if (typeof avoidClipping !== 'boolean') throw new UserError('"avoidClipping" must be true or false.');
  const loudnessTarget = loudnessTargetOf(b['loudnessTarget']);
  const bpm = b['bpm'] === undefined || b['bpm'] === null ? null : num(b['bpm'], BPM_MIN, BPM_MAX);
  if (Number.isNaN(bpm)) throw new UserError(`The tempo of a mix must be between ${BPM_MIN} and ${BPM_MAX} beats per minute.`);

  const clips: MixClip[] = [];
  const rates = new Set<number>();
  const ids = new Set<string>();
  for (const raw of b['clips'] as unknown[]) {
    const c = (raw ?? {}) as Record<string, unknown>;
    const id = c['id'];
    if (typeof id !== 'string' || !/^[a-z0-9]{1,24}$/.test(id) || ids.has(id)) throw new UserError('Each clip needs its own short id.');
    ids.add(id);
    const sourceId = c['sourceId'];
    const info = typeof sourceId === 'string' ? store.get(sourceId) : null;
    if (!info || info.state !== 'ready' || !info.media) throw new UserError('A clip refers to a source that is not loaded.', 409);
    if (info.media.channels > 2) throw new UserError(`“${info.title}” has ${info.media.channels} channels; a mix takes mono and stereo sources.`);
    const start = int(c['start']);
    const end = int(c['end']);
    if (!(start >= 0) || !(end > start) || !(end <= info.frames)) throw new UserError(`A clip of “${info.title}” must satisfy 0 <= start < end <= ${info.frames} (in frames).`);
    const at = int(c['at']);
    if (Number.isNaN(at)) throw new UserError('A clip must begin at a whole frame of the mix, 0 or later.');
    const gainDb = c['gainDb'] === undefined ? 0 : num(c['gainDb'], GAIN_MIN_DB, GAIN_MAX_DB);
    if (Number.isNaN(gainDb)) throw new UserError(`A clip gain must be between ${GAIN_MIN_DB} and +${GAIN_MAX_DB} dB.`);
    const fadeInMs = c['fadeInMs'] === undefined ? 0 : num(c['fadeInMs'], 0, MAX_FADE_MS);
    const fadeOutMs = c['fadeOutMs'] === undefined ? 0 : num(c['fadeOutMs'], 0, MAX_FADE_MS);
    if (Number.isNaN(fadeInMs) || Number.isNaN(fadeOutMs)) throw new UserError(`A fade must be between 0 and ${MAX_FADE_MS} ms.`);
    const pan = c['pan'] === undefined ? 0 : num(c['pan'], -PAN_MAX, PAN_MAX);
    if (Number.isNaN(pan)) throw new UserError(`A clip's pan must be between −${PAN_MAX} (left) and ${PAN_MAX} (right).`);
    const reverse = c['reverse'] === undefined ? false : c['reverse'];
    if (typeof reverse !== 'boolean') throw new UserError('"reverse" must be true or false.');
    const speed = c['speed'] === undefined ? 1 : num(c['speed'], SPEED_MIN, SPEED_MAX);
    if (Number.isNaN(speed)) throw new UserError(`A clip's speed must be between ${SPEED_MIN} and ${SPEED_MAX} times its own.`);
    const pitch = c['pitch'] === undefined ? 0 : num(c['pitch'], -PITCH_MAX, PITCH_MAX);
    if (Number.isNaN(pitch)) throw new UserError(`A clip's pitch shift must be between −${PITCH_MAX} and ${PITCH_MAX} semitones.`);
    if ((speed !== 1 || pitch !== 0) && end - start > MAX_STRETCH_SECONDS * info.media.sampleRate) {
      throw new UserError(`A clip with a changed speed or pitch can hold at most ${MAX_STRETCH_SECONDS / 60} minutes of its source; “${info.title}” holds more. Split it first.`);
    }
    rates.add(info.media.sampleRate);
    clips.push({ id, sourceId: info.id, start, end, at, gainDb, fadeInMs, fadeOutMs, pan, reverse, speed, pitch });
  }
  if (clips.length === 0) return { sampleRate: 0, clips, masterGainDb, avoidClipping, loudnessTarget, bpm };

  const sampleRate = b['sampleRate'];
  if (typeof sampleRate !== 'number' || !rates.has(sampleRate)) {
    throw new UserError(`The sample rate of a mix must be that of one of its sources (${[...rates].sort((x, y) => x - y).join(', ')} Hz).`);
  }
  const length = mixLength(clips.map((c) => ({ at: c.at, frames: clipFrames(c.end - c.start, store.get(c.sourceId)!.media!.sampleRate, sampleRate, c.speed) })));
  if (length > MAX_MIX_SECONDS * sampleRate) throw new UserError(`A mix can be at most ${MAX_MIX_SECONDS / 60} minutes long.`);
  return { sampleRate, clips, masterGainDb, avoidClipping, loudnessTarget, bpm };
}

/** Length of a valid mix in frames. */
export function mixFrames(doc: MixDoc, store: Store): number {
  return mixLength(doc.clips.map((c) => ({ at: c.at, frames: clipFrames(c.end - c.start, store.get(c.sourceId)!.media!.sampleRate, doc.sampleRate, c.speed) })));
}

interface Placed {
  report: MixClipReport;
  fh: FileHandle;
  /** Opened for this render (a resampled clip): closed afterwards. */
  own: boolean;
  channels: number;
  /** Frame of `fh` where the clip begins. */
  first: number;
  /** Frames `fh` must hold from `first`; fewer is an error for a source, silence for a resampled clip. */
  mustHold: number;
  gain: number;
  left: number;
  right: number;
}

/**
 * Frames [start, end) of a source made ready for a mix at `rate`, as a float file at `dest`: resampled by
 * ffmpeg when its rate differs or its pitch is shifted, then time-stretched here when its speed still
 * differs from the one asked for. Returns what each step did.
 *
 * Pitch is shifted the way a tape does it: the samples are read as if recorded at a higher or lower rate
 * (which changes pitch and speed together) and resampled; the stretch then puts the speed back.
 */
async function processClip(
  tools: Tools,
  pcm: FileHandle,
  channels: number,
  sourceRate: number,
  clip: MixClip,
  rate: number,
  frames: number,
  dest: string,
  signal: AbortSignal,
): Promise<{ resampledFrames: number | null; stretchedBy: number }> {
  const cut = `${dest}.cut`;
  const resampled = `${dest}.rs`;
  try {
    const out = await open(cut, 'w');
    try {
      for (let at = clip.start; at < clip.end; at += CHUNK) {
        const n = Math.min(CHUNK, clip.end - at);
        const data = await readFrames(pcm, channels, at, n);
        if (data.length !== n * channels) throw new Error('The decoded file is shorter than its recorded length.');
        await out.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
      }
    } finally {
      await out.close();
    }
    const readAt = pitchedRate(sourceRate, clip.pitch);
    let resampledFrames: number | null = null;
    let current = cut;
    if (readAt !== rate) {
      const r = await run(
        tools.ffmpeg,
        ['-nostdin', '-hide_banner', '-v', 'error', '-f', 'f32le', '-ar', String(readAt), '-ac', String(channels), '-i', cut, '-af', `aresample=${rate}`, '-c:a', 'pcm_f32le', '-f', 'f32le', '-y', resampled],
        { signal },
      );
      if (r.code !== 0) throw new Error(`ffmpeg could not resample a clip: ${lastLine(r.stderr)}`);
      resampledFrames = Math.floor((await stat(resampled)).size / (channels * 4));
      current = resampled;
    }
    // Reading at another rate already changed the speed by readAt / sourceRate; the stretch supplies the rest.
    const stretchedBy = (clip.speed * sourceRate) / readAt;
    if (Math.abs(stretchedBy - 1) < 1e-9) {
      await rename(current, dest);
      return { resampledFrames, stretchedBy: 1 };
    }
    const bytes = await readFile(current);
    const input = new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.length / 4));
    const stretched = await stretch(input, channels, rate, stretchedBy, frames, signal);
    await writeFile(dest, Buffer.from(stretched.buffer, stretched.byteOffset, stretched.byteLength));
    return { resampledFrames, stretchedBy };
  } finally {
    await rm(cut, { force: true });
    await rm(resampled, { force: true });
  }
}

/**
 * Render a valid mix to `dest` as interleaved floats. `tmp` is a path prefix
 * for the files of resampled clips, which are removed before this returns.
 */
export async function renderMix(tools: Tools, store: Store, doc: MixDoc, dest: string, tmp: string, signal: AbortSignal, minChannels = 1): Promise<MixRender> {
  if (doc.clips.length === 0) throw new UserError('The mix is empty: add a selection to it first.');
  const rate = doc.sampleRate;
  const placed: Placed[] = [];
  const temps: string[] = [];
  try {
    let channels = minChannels;
    for (const [i, clip] of doc.clips.entries()) {
      const src = await store.ready(clip.sourceId);
      const sourceFrames = clip.end - clip.start;
      const frames = clipFrames(sourceFrames, src.media.sampleRate, rate, clip.speed);
      const fades = fitFades(frames, msToFrames(clip.fadeInMs, rate), msToFrames(clip.fadeOutMs, rate));
      const report: MixClipReport = {
        id: clip.id,
        sourceId: clip.sourceId,
        title: src.info.title,
        start: clip.start,
        end: clip.end,
        sourceSampleRate: src.media.sampleRate,
        sourceChannels: src.media.channels,
        at: clip.at,
        frames,
        resampledFrames: null,
        gainDb: clip.gainDb,
        fadeInFrames: fades.fadeIn,
        fadeOutFrames: fades.fadeOut,
        pan: clip.pan,
        reverse: clip.reverse,
        speed: clip.speed,
        pitch: clip.pitch,
        stretchedBy: 1,
      };
      // A panned clip needs two sides to move between, whatever its source has.
      channels = Math.max(channels, src.media.channels, clip.pan !== 0 ? 2 : 1);
      const [left, right] = panGains(clip.pan);
      if (src.media.sampleRate === rate && clip.speed === 1 && clip.pitch === 0) {
        placed.push({ report, fh: src.pcm, own: false, channels: src.media.channels, first: clip.start, mustHold: frames, gain: dbToGain(clip.gainDb), left, right });
      } else {
        const file = `${tmp}.clip${i}.f32`;
        temps.push(file);
        const did = await processClip(tools, src.pcm, src.media.channels, src.media.sampleRate, clip, rate, frames, file, signal);
        report.resampledFrames = did.resampledFrames;
        report.stretchedBy = did.stretchedBy;
        placed.push({ report, fh: await open(file, 'r'), own: true, channels: src.media.channels, first: 0, mustHold: 0, gain: dbToGain(clip.gainDb), left, right });
      }
    }
    const total = mixLength(placed.map((p) => p.report));

    /** One pass over the mix with `mixGain` applied; writes `dest` and measures it. */
    const pass = async (mixGain: number): Promise<{ peak: number; over: number }> => {
      let peak = 0;
      let over = 0;
      const out = await open(dest, 'w');
      try {
        for (let at0 = 0; at0 < total; at0 += CHUNK) {
          signal.throwIfAborted();
          const n = Math.min(CHUNK, total - at0);
          const acc = new Float64Array(n * channels);
          for (const p of placed) {
            const r = p.report;
            const lo = Math.max(at0, r.at);
            const hi = Math.min(at0 + n, r.at + r.frames);
            if (lo >= hi) continue;
            const span = hi - lo;
            const pos = lo - r.at;
            // A reversed clip reads the mirrored stretch of its file and walks it backwards.
            const offset = r.reverse ? r.frames - (pos + span) : pos;
            const data = await readFrames(p.fh, p.channels, p.first + offset, span);
            const got = Math.floor(data.length / p.channels);
            if (got < span && offset + got < p.mustHold) throw new Error('The decoded file is shorter than its recorded length.');
            const g0 = p.gain * mixGain;
            for (let i = 0; i < span; i++) {
              const k = r.reverse ? span - 1 - i : i;
              // Past the end of a resampled clip's file there is silence.
              if (k >= got) continue;
              const g = g0 * fadeAt(pos + i, r.frames, r.fadeInFrames, r.fadeOutFrames);
              const o = (lo - at0 + i) * channels;
              if (channels === 1) {
                acc[o]! += data[k]! * g;
              } else if (p.channels === 2) {
                acc[o]! += data[k * 2]! * g * p.left;
                acc[o + 1]! += data[k * 2 + 1]! * g * p.right;
              } else {
                // A mono clip in a stereo mix sounds from both sides.
                const v = data[k]! * g;
                acc[o]! += v * p.left;
                acc[o + 1]! += v * p.right;
              }
            }
          }
          const f32 = new Float32Array(acc);
          for (let k = 0; k < f32.length; k++) {
            const a = Math.abs(f32[k]!);
            if (a > peak) peak = a;
            if (a > 1) over++;
          }
          await out.write(Buffer.from(f32.buffer));
        }
      } finally {
        await out.close();
      }
      return { peak, over };
    };

    const master = dbToGain(doc.masterGainDb);
    const shape = { file: dest, frames: total, sampleRate: rate, channels };
    let measured = await pass(master);
    let lufs = await measureLoudness(tools, shape, signal);
    // The loudness target asks for one gain; "avoid clipping" then takes back what would not fit.
    let wanted = 1;
    if (doc.loudnessTarget !== null && lufs !== null) wanted = dbToGain(doc.loudnessTarget - lufs);
    let scale = wanted;
    if (doc.avoidClipping && measured.peak * wanted > 1) scale = PROTECT_PEAK / measured.peak;
    const loudnessGainDb = wanted === 1 ? 0 : 20 * Math.log10(wanted);
    const protectionGainDb = scale === wanted ? 0 : 20 * Math.log10(scale / wanted);
    if (scale !== 1) {
      measured = await pass(master * scale);
      lufs = await measureLoudness(tools, shape, signal);
    }
    return {
      sampleRate: rate,
      channels,
      frames: total,
      peak: measured.peak,
      masterGainDb: doc.masterGainDb,
      protectionGainDb,
      overSamples: measured.over,
      lufs,
      loudnessTarget: doc.loudnessTarget,
      loudnessGainDb,
      clips: placed.map((p) => p.report),
    };
  } catch (err) {
    await rm(dest, { force: true });
    throw err;
  } finally {
    for (const p of placed) if (p.own) await p.fh.close().catch(() => {});
    for (const f of temps) await rm(f, { force: true });
  }
}

/**
 * The saved mix and the rendered files. `mix.json` holds the one mix being
 * worked on; `mixes/` holds rendered files, each with a `.json` beside it.
 */
export class Mixes {
  private readonly store: Store;
  private readonly tools: Tools;
  private readonly file: string;
  readonly dir: string;
  /** Mixes saved under a name: one `<id>.json` each, holding the name, the time and the document. */
  private readonly savedDir: string;
  private doc: MixDoc = EMPTY_MIX;

  constructor(dataDir: string, store: Store, tools: Tools) {
    this.store = store;
    this.tools = tools;
    this.file = path.join(dataDir, 'mix.json');
    this.dir = path.join(dataDir, 'mixes');
    this.savedDir = path.join(dataDir, 'saved-mixes');
  }

  /** Read the saved mix, without the clips whose source is no longer there, and clear unfinished renders. */
  async load(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await mkdir(this.savedDir, { recursive: true });
    for (const name of await readdir(this.dir)) {
      if (name.startsWith('tmp-')) await rm(path.join(this.dir, name), { force: true });
    }
    let saved: unknown;
    try {
      saved = JSON.parse(await readFile(this.file, 'utf8'));
    } catch {
      return;
    }
    this.doc = this.salvage(saved).doc;
  }

  /** A stored document as a valid mix: as it is when it holds, else without the clips whose source is gone, else empty. */
  private salvage(saved: unknown): { doc: MixDoc; dropped: number } {
    try {
      return { doc: validateMix(saved, this.store), dropped: 0 };
    } catch {
      const s = (saved ?? {}) as { clips?: unknown };
      const all = Array.isArray(s.clips) ? s.clips : [];
      const clips = all.filter((c) => this.store.get((c as MixClip | null)?.sourceId ?? '')?.state === 'ready');
      try {
        return { doc: this.settle({ ...(saved as object), clips } as MixDoc), dropped: all.length - clips.length };
      } catch {
        return { doc: EMPTY_MIX, dropped: all.length };
      }
    }
  }

  private async readSaved(): Promise<{ id: string; name: string; savedAt: number; mix: unknown }[]> {
    const found = [];
    for (const file of await readdir(this.savedDir)) {
      const m = /^([a-f0-9]{12})\.json$/.exec(file);
      if (!m) continue;
      try {
        const s = JSON.parse(await readFile(path.join(this.savedDir, file), 'utf8')) as { name?: unknown; savedAt?: unknown; mix?: unknown };
        const name = cleanName(s.name);
        if (name !== null) found.push({ id: m[1]!, name, savedAt: typeof s.savedAt === 'number' ? s.savedAt : 0, mix: s.mix });
      } catch {
        // A file that cannot be read is not a saved mix.
      }
    }
    return found;
  }

  /** The mixes saved under a name, by name. */
  async listSaved(): Promise<SavedMix[]> {
    return (await this.readSaved())
      .map((s) => ({ id: s.id, name: s.name, clips: Array.isArray((s.mix as { clips?: unknown } | null)?.clips) ? (s.mix as { clips: unknown[] }).clips.length : 0, savedAt: s.savedAt }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  /** Keep a mix under a name. A mix already saved under that name (letter case aside) is replaced. */
  async saveAs(body: unknown): Promise<SavedMix> {
    const b = (body ?? {}) as { name?: unknown; mix?: unknown };
    const name = cleanName(b.name);
    if (name === null) throw new UserError(`A saved mix needs a name of 1 to ${MAX_NAME_LENGTH} characters.`);
    const doc = validateMix(b.mix, this.store);
    if (doc.clips.length === 0) throw new UserError('The mix is empty: there is nothing to save.');
    const all = await this.readSaved();
    const same = all.find((s) => s.name.toLowerCase() === name.toLowerCase());
    if (!same && all.length >= MAX_SAVED_MIXES) throw new UserError(`At most ${MAX_SAVED_MIXES} mixes can be saved. Delete one first.`);
    const id = same?.id ?? randomBytes(6).toString('hex');
    const savedAt = Date.now();
    const file = path.join(this.savedDir, `${id}.json`);
    const tmp = `${file}.${randomBytes(4).toString('hex')}`;
    await writeFile(tmp, JSON.stringify({ name, savedAt, mix: doc }));
    await rename(tmp, file);
    return { id, name, clips: doc.clips.length, savedAt };
  }

  /** Make a saved mix the one being worked on. Clips whose source is gone are left out, and counted. */
  async loadSaved(id: string): Promise<{ mix: MixDoc; name: string; dropped: number }> {
    const found = (await this.readSaved()).find((s) => s.id === id);
    if (!found) throw new UserError('No such saved mix.', 404);
    const { doc, dropped } = this.salvage(found.mix);
    await this.write(doc);
    return { mix: doc, name: found.name, dropped };
  }

  async deleteSaved(id: string): Promise<void> {
    if (!(await this.readSaved()).some((s) => s.id === id)) throw new UserError('No such saved mix.', 404);
    await rm(path.join(this.savedDir, `${id}.json`), { force: true });
  }

  get(): MixDoc {
    return this.doc;
  }

  /** A mix whose sample rate is still one of its sources': when the source that gave the rate is gone, the first clip's is taken. */
  private settle(doc: MixDoc): MixDoc {
    const rates = doc.clips.map((c) => this.store.get(c.sourceId)?.media?.sampleRate ?? 0);
    const sampleRate = rates.includes(doc.sampleRate) ? doc.sampleRate : (rates[0] ?? 0);
    return validateMix({ ...doc, sampleRate }, this.store);
  }

  async save(body: unknown): Promise<MixDoc> {
    const doc = validateMix(body, this.store);
    await this.write(doc);
    return doc;
  }

  private async write(doc: MixDoc): Promise<void> {
    const tmp = `${this.file}.${randomBytes(4).toString('hex')}`;
    await writeFile(tmp, JSON.stringify(doc));
    await rename(tmp, this.file);
    this.doc = doc;
  }

  /** A source was deleted: its clips leave the mix. Returns how many did. */
  async dropSource(sourceId: string): Promise<number> {
    const clips = this.doc.clips.filter((c) => c.sourceId !== sourceId);
    const removed = this.doc.clips.length - clips.length;
    if (removed > 0) await this.write(this.settle({ ...this.doc, clips }));
    return removed;
  }

  /** Render a mix for listening. The caller removes `file`. */
  async preview(body: unknown, signal: AbortSignal): Promise<{ file: string; render: MixRender }> {
    const doc = validateMix(body, this.store);
    const tmp = path.join(this.dir, `tmp-${randomBytes(6).toString('hex')}`);
    const file = `${tmp}.f32`;
    return { file, render: await renderMix(this.tools, this.store, doc, file, tmp, signal) };
  }

  /** Loudness of each clip as it sounds in the mix, measured by rendering it alone. */
  async clipLoudness(body: unknown, signal: AbortSignal): Promise<ClipLoudness[]> {
    const doc = validateMix(body, this.store);
    const channels = doc.clips.some((c) => c.pan !== 0 || this.store.get(c.sourceId)!.media!.channels === 2) ? 2 : 1;
    const tmp = path.join(this.dir, `tmp-${randomBytes(6).toString('hex')}`);
    const file = `${tmp}.f32`;
    const found: ClipLoudness[] = [];
    try {
      for (const clip of doc.clips) {
        const alone: MixDoc = { sampleRate: doc.sampleRate, clips: [{ ...clip, at: 0 }], masterGainDb: 0, avoidClipping: false, loudnessTarget: null, bpm: null };
        found.push({ id: clip.id, lufs: (await renderMix(this.tools, this.store, alone, file, tmp, signal, channels)).lufs });
      }
    } finally {
      await rm(file, { force: true });
    }
    return found;
  }

  async export(body: unknown, signal: AbortSignal): Promise<MixExportResult> {
    const b = (body ?? {}) as Partial<Record<keyof MixExportRequest, unknown>>;
    const doc = validateMix(b.mix, this.store);
    const format = b.format as FormatId;
    const spec = typeof format === 'string' && Object.hasOwn(FORMATS, format) ? FORMATS[format] : null;
    if (!spec) throw new UserError('Unknown format.');
    const quality = typeof b.quality === 'string' ? b.quality : spec.defaultQuality;
    if (!spec.qualities.some((q) => q.id === quality)) throw new UserError('Unknown quality for this format.');
    const name = safeFileName(typeof b.name === 'string' ? b.name : 'mix');

    const id = randomBytes(6).toString('hex');
    const tmp = path.join(this.dir, `tmp-${id}`);
    const reference = `${tmp}.f32`;
    const file = path.join(this.dir, `${id}.${spec.ext}`);
    try {
      const render = await renderMix(this.tools, this.store, doc, reference, tmp, signal);
      const checked = await encodeChecked(this.tools, { file: reference, frames: render.frames, sampleRate: render.sampleRate, channels: render.channels }, { file, format, quality, title: name }, signal);
      const result: MixExportResult = { ...render, id, filename: `${name}.${spec.ext}`, bytes: checked.bytes, sha256: checked.sha256, format, quality, verification: checked.verification };
      try {
        await writeFile(path.join(this.dir, `${id}.json`), JSON.stringify(result));
      } catch (err) {
        await rm(file, { force: true });
        throw err;
      }
      await this.prune();
      return result;
    } finally {
      await rm(reference, { force: true });
    }
  }

  /** A rendered mix and the path of its file. */
  async exported(id: string): Promise<{ result: MixExportResult; file: string }> {
    try {
      const result = JSON.parse(await readFile(path.join(this.dir, `${id}.json`), 'utf8')) as MixExportResult;
      return { result, file: path.join(this.dir, `${id}.${FORMATS[result.format].ext}`) };
    } catch {
      throw new UserError('No such export.', 404);
    }
  }

  /** Keep the newest rendered mixes; remove the rest. */
  private async prune(): Promise<void> {
    const found: { id: string; time: number }[] = [];
    for (const name of await readdir(this.dir)) {
      const m = /^([a-f0-9]{12})\.json$/.exec(name);
      if (m) found.push({ id: m[1]!, time: (await stat(path.join(this.dir, name))).mtimeMs });
    }
    found.sort((a, b) => b.time - a.time);
    for (const old of found.slice(KEPT_MIX_EXPORTS)) {
      for (const name of await readdir(this.dir)) {
        if (name.startsWith(`${old.id}.`)) await rm(path.join(this.dir, name), { force: true });
      }
    }
  }
}
