/**
 * Finding a steady tempo in a stretch of a source.
 *
 * This is an estimate, and it says so. The method:
 *   1. An onset envelope: how much the spectrum grows from one 5 ms step to the
 *      next (spectral flux of log magnitudes), which peaks where notes and drum
 *      hits begin.
 *   2. The beat length that the envelope repeats at, from its autocorrelation,
 *      with a mild preference for tempos near 120 beats per minute.
 *   3. That length refined against the whole stretch: the envelope is folded at
 *      candidate lengths, and the length whose fold is sharpest wins. Over
 *      minutes this separates tempos a few thousandths of a beat per minute apart.
 *   4. The position of the beats: where that fold peaks.
 *
 * It assumes one tempo throughout. Music that speeds up, slows down or has no
 * regular pulse gives a low confidence or no answer.
 *
 * Known limits, measured on synthetic drum patterns (kick, snare, off-beat
 * hats, chords): 96, 128 and 140 BPM come out within 0.01 BPM; 72 comes out as
 * 144 and 165 as 110, because a pattern also repeats at half, double and
 * two-thirds of its beat and the method leans towards 120. The page offers
 * ×2 and ÷2 and lets the tempo be typed. Scoring longer repetitions (four
 * beats) and a weaker preference were tried and made 128 come out as 85.3.
 */
import type { FileHandle } from 'node:fs/promises';
import { BPM_MAX, BPM_MIN } from '../shared/beats.ts';
import { readFrames } from './pcm.ts';

/** Envelope values per second. */
export const ENVELOPE_RATE = 200;
/** Longest stretch analysed, in seconds; a longer one is analysed from its start. */
export const MAX_TEMPO_SECONDS = 1200;
/** Shortest stretch that can hold a tempo, in seconds. */
export const MIN_TEMPO_SECONDS = 4;

/** Below this the envelope does not repeat enough to call it a tempo (noise without a pulse measures about 0.03). */
export const MIN_CONFIDENCE = 0.1;

export interface TempoEstimate {
  bpm: number;
  /** Frame of the first beat at or after the start of the analysed stretch. */
  anchor: number;
  /** 0 to 1: how regularly the envelope repeats at this tempo. */
  confidence: number;
  /** Frames analysed, from the start of the stretch. */
  analysedFrames: number;
}

/** In-place radix-2 FFT. The length must be a power of two. */
export function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j]!, re[i]!];
      [im[i], im[j]] = [im[j]!, im[i]!];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const xr = re[b]! * cr - im[b]! * ci;
        const xi = re[b]! * ci + im[b]! * cr;
        re[b] = re[a]! - xr;
        im[b] = im[a]! - xi;
        re[a]! += xr;
        im[a]! += xi;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
}

/** Window length for the envelope: the power of two nearest to 23 ms. */
export function windowFor(sampleRate: number): number {
  return 2 ** Math.round(Math.log2(sampleRate * 0.023));
}

/**
 * The onset envelope of mono samples: one value per `hop` frames. Value t
 * compares the window starting at frame t * hop with the one before it.
 * Pauses now and then so that a long analysis does not hold up the server.
 */
export async function onsetEnvelope(mono: Float32Array, n: number, hop: number, signal?: AbortSignal): Promise<Float32Array> {
  const steps = mono.length < n ? 0 : Math.floor((mono.length - n) / hop) + 1;
  const env = new Float32Array(steps);
  const hann = new Float64Array(n);
  for (let i = 0; i < n; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  let prev = new Float64Array(n / 2);
  let cur = new Float64Array(n / 2);
  for (let t = 0; t < steps; t++) {
    // This is the long part: let other requests through every few thousand steps (a fraction of a second).
    if (t % 4096 === 4095) {
      await new Promise((resolve) => setImmediate(resolve));
      signal?.throwIfAborted();
    }
    const at = t * hop;
    for (let i = 0; i < n; i++) {
      re[i] = mono[at + i]! * hann[i]!;
      im[i] = 0;
    }
    fft(re, im);
    let flux = 0;
    for (let k = 1; k < n / 2; k++) {
      const mag = Math.log1p(1000 * Math.hypot(re[k]!, im[k]!));
      cur[k] = mag;
      const d = mag - prev[k]!;
      if (d > 0) flux += d;
    }
    env[t] = t === 0 ? 0 : flux;
    [prev, cur] = [cur, prev];
  }
  // Keep what stands above the local average: steady loudness is not an onset.
  const half = Math.round(ENVELOPE_RATE * 0.25);
  const out = new Float32Array(steps);
  let sum = 0;
  let lo = 0;
  let hi = 0;
  for (let t = 0; t < steps; t++) {
    while (hi < Math.min(steps, t + half + 1)) sum += env[hi++]!;
    while (lo < t - half) sum -= env[lo++]!;
    out[t] = Math.max(0, env[t]! - sum / (hi - lo));
  }
  return out;
}

/** Fold the envelope at `period` (in envelope steps) and return the height and position of the sharpest point. */
function fold(env: Float32Array, period: number): { score: number; phase: number } {
  const bins = Math.ceil(period);
  const acc = new Float64Array(bins + 1);
  for (let t = 0; t < env.length; t++) {
    const v = env[t]!;
    if (v === 0) continue;
    const p = t - Math.floor(t / period) * period;
    const b = Math.floor(p);
    const f = p - b;
    acc[b]! += v * (1 - f);
    acc[b + 1]! += v * f;
  }
  // The last bin and the first are neighbours.
  acc[0]! += acc[bins]!;
  let best = 0;
  for (let b = 1; b < bins; b++) if (acc[b]! > acc[best]!) best = b;
  const l = acc[(best - 1 + bins) % bins]!;
  const c = acc[best]!;
  const r = acc[(best + 1) % bins]!;
  const denom = l - 2 * c + r;
  const shift = denom < 0 ? (0.5 * (l - r)) / denom : 0;
  return { score: c + l / 2 + r / 2, phase: (((best + shift) % period) + period) % period };
}

/** The tempo of an onset envelope, in envelope steps per beat, with where the beats fall. Null when nothing repeats. */
export function tempoOf(env: Float32Array): { period: number; phase: number; confidence: number } | null {
  const minLag = Math.floor((ENVELOPE_RATE * 60) / BPM_MAX);
  const maxLag = Math.ceil((ENVELOPE_RATE * 60) / BPM_MIN);
  if (env.length < maxLag * 2) return null;
  // Around its mean, so that a steady level does not look like a repetition.
  let mean = 0;
  for (let t = 0; t < env.length; t++) mean += env[t]!;
  mean /= env.length;
  const centred = new Float64Array(env.length);
  for (let t = 0; t < env.length; t++) centred[t] = env[t]! - mean;
  const acf = new Float64Array(maxLag * 2 + 1);
  for (let lag = 0; lag <= maxLag * 2; lag++) {
    let s = 0;
    for (let t = lag; t < env.length; t++) s += centred[t]! * centred[t - lag]!;
    // Per overlapping pair, so that long lags are not at a disadvantage.
    acf[lag] = s / (env.length - lag);
  }
  if (!(acf[0]! > 0)) return null;
  let bestLag = 0;
  let bestScore = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    const bpm = (ENVELOPE_RATE * 60) / lag;
    const prior = Math.exp(-0.5 * Math.log2(bpm / 120) ** 2);
    // A true beat length also repeats at twice itself. A beat is rarely a whole number of steps, so the
    // neighbouring lags count too.
    const near = (l: number) => Math.max(acf[l - 1]!, acf[l]!, acf[l + 1]!);
    const score = prior * (near(lag) + 0.5 * near(lag * 2));
    if (score > bestScore) [bestLag, bestScore] = [lag, score];
  }
  if (bestLag === 0) return null;
  const confidence = Math.max(0, Math.min(1, acf[bestLag]! / acf[0]!));

  // Refine against the whole envelope: first within a step either side, then ever closer.
  let period = bestLag;
  let best = fold(env, period);
  for (let span = 1, round = 0; round < 4; span /= 20, round++) {
    const centre = period;
    for (let i = -20; i <= 20; i++) {
      const p = centre + (i * span) / 20;
      if (p <= 2) continue;
      const f = fold(env, p);
      if (f.score > best.score) {
        best = f;
        period = p;
      }
    }
  }
  return { period, phase: best.phase, confidence };
}

/** Mono samples of frames [start, end) of a decoded file. */
async function readMono(pcm: FileHandle, channels: number, start: number, end: number, signal: AbortSignal): Promise<Float32Array> {
  const mono = new Float32Array(end - start);
  const chunk = 1 << 16;
  for (let at = start; at < end; at += chunk) {
    signal.throwIfAborted();
    const n = Math.min(chunk, end - at);
    const data = await readFrames(pcm, channels, at, n);
    if (data.length !== n * channels) throw new Error('The decoded file is shorter than its recorded length.');
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let c = 0; c < channels; c++) s += data[i * channels + c]!;
      mono[at - start + i] = s / channels;
    }
  }
  return mono;
}

/**
 * Where in its window an onset makes the envelope peak, as a fraction of the
 * window length from the window's start. Measured with clicks at known frames
 * at 22.05 to 96 kHz (tests/unit/tempo.test.ts): the growth of the spectrum is
 * largest when the click has come about three quarters of the way into the
 * window (0.62 to 0.78 across the cases).
 */
export const ONSET_IN_WINDOW = 0.75;

/** Estimate the tempo of frames [start, end). Null when no steady beat is found. */
export async function estimateTempo(pcm: FileHandle, channels: number, sampleRate: number, start: number, end: number, signal: AbortSignal): Promise<TempoEstimate | null> {
  const analysed = Math.min(end - start, MAX_TEMPO_SECONDS * sampleRate);
  if (analysed < MIN_TEMPO_SECONDS * sampleRate) return null;
  const mono = await readMono(pcm, channels, start, start + analysed, signal);
  const n = windowFor(sampleRate);
  // The step is a whole number of frames; the envelope's true rate follows from it.
  const hop = Math.round(sampleRate / ENVELOPE_RATE);
  const found = tempoOf(await onsetEnvelope(mono, n, hop, signal));
  if (!found || found.confidence < MIN_CONFIDENCE) return null;
  const bpm = (60 * sampleRate) / (found.period * hop);
  if (!(bpm >= BPM_MIN && bpm <= BPM_MAX)) return null;
  const beat = found.period * hop;
  let first = found.phase * hop + n * ONSET_IN_WINDOW;
  first -= Math.floor(first / beat) * beat;
  return { bpm, anchor: start + Math.round(first), confidence: found.confidence, analysedFrames: analysed };
}
