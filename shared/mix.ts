/**
 * A mix: clips cut from loaded sources, placed on one timeline and summed.
 *
 * Everything is a frame index. A clip is frames [start, end) of its source; `at`
 * is the frame of the mix (at the mix's sample rate) where its first frame
 * lands. A clip whose source has another sample rate is resampled to the mix's
 * rate before it is placed, and its length in the mix is the nearest whole
 * number of frames to its duration.
 */
import type { ExportVerification, FormatId } from './protocol.ts';

export interface MixClip {
  /** Chosen by the page; unique within the mix. */
  id: string;
  sourceId: string;
  /** First frame of the clip in its source. */
  start: number;
  /** One past its last frame in its source. */
  end: number;
  /** Frame of the mix where the clip begins. */
  at: number;
  gainDb: number;
  fadeInMs: number;
  fadeOutMs: number;
  /** Balance, from −100 (left only) to 100 (right only). 0 leaves both sides as they are. */
  pan: number;
  /** Play the clip's frames from last to first. */
  reverse: boolean;
  /** How fast the clip plays: 1 is its own speed, 2 twice as fast and half as long. Pitch is kept. */
  speed: number;
  /** Pitch shift in semitones; 0 is none. Length is kept. */
  pitch: number;
}

export interface MixDoc {
  /** Sample rate of the mix: the rate of one of its sources. 0 while the mix is empty. */
  sampleRate: number;
  clips: MixClip[];
  /** Gain applied to the whole mix. */
  masterGainDb: number;
  /** Lower the whole mix, only as far as needed, when its highest sample would be above full scale. */
  avoidClipping: boolean;
  /** Bring the whole mix to this integrated loudness, in LUFS, with one gain. Null leaves the level as it is. */
  loudnessTarget: number | null;
  /** Tempo of the mix in beats per minute, for its beat lines and for matching clips to it. Null for none. Beat 1 is frame 0. */
  bpm: number | null;
}

export const EMPTY_MIX: MixDoc = { sampleRate: 0, clips: [], masterGainDb: 0, avoidClipping: true, loudnessTarget: null, bpm: null };

export const MAX_MIX_CLIPS = 64;
/** Longest mix, in seconds. */
export const MAX_MIX_SECONDS = 3600;
export const GAIN_MIN_DB = -60;
export const GAIN_MAX_DB = 24;
export const MAX_FADE_MS = 600_000;
export const PAN_MAX = 100;
export const SPEED_MIN = 0.5;
export const SPEED_MAX = 2;
export const PITCH_MAX = 12;
/** Longest stretch of a source, in seconds, that a clip with a changed speed or pitch can hold. */
export const MAX_STRETCH_SECONDS = 600;
/** With "avoid clipping", the highest sample is brought to this level (−0.1 dBFS) when it would be above full scale. */
export const PROTECT_PEAK = 10 ** (-0.1 / 20);

/** What one clip became in a rendered mix. */
export interface MixClipReport {
  id: string;
  sourceId: string;
  title: string;
  start: number;
  end: number;
  sourceSampleRate: number;
  sourceChannels: number;
  /** Frame of the mix where it begins, and its length there. */
  at: number;
  frames: number;
  /** Set when the clip was resampled: the frames ffmpeg's resampler produced, before fitting to `frames`. */
  resampledFrames: number | null;
  gainDb: number;
  fadeInFrames: number;
  fadeOutFrames: number;
  pan: number;
  reverse: boolean;
  speed: number;
  pitch: number;
  /** The speed change made by time-stretching (1 when none was needed), after any resampling. */
  stretchedBy: number;
}

/** Measured facts of a rendered mix. */
export interface MixRender {
  sampleRate: number;
  channels: number;
  frames: number;
  /** Highest absolute sample of the mix as rendered, full scale = 1. */
  peak: number;
  masterGainDb: number;
  /** Gain added by "avoid clipping": 0, or negative when the mix was lowered. */
  protectionGainDb: number;
  /** Samples of the rendered mix above full scale. */
  overSamples: number;
  /** Integrated loudness (EBU R128) of the mix as rendered, in LUFS; null when shorter than 0.4 s or too quiet to measure. */
  lufs: number | null;
  /** The loudness asked for, or null. */
  loudnessTarget: number | null;
  /** Gain the target asked for, in dB, before "avoid clipping" had its say. 0 when there is no target or nothing to measure. */
  loudnessGainDb: number;
  clips: MixClipReport[];
}

/** A mix saved under a name, as listed. */
export interface SavedMix {
  id: string;
  name: string;
  clips: number;
  /** When it was saved, in milliseconds since 1970. */
  savedAt: number;
}

export const MAX_SAVED_MIXES = 100;

/** Loudness of each clip as it sounds in the mix: alone, with its gain, fades and pan, in the mix's channels. */
export interface ClipLoudness {
  id: string;
  lufs: number | null;
}

export interface MixExportRequest {
  mix: MixDoc;
  format: FormatId;
  quality: string;
  name: string;
}

export interface MixExportResult extends MixRender {
  id: string;
  filename: string;
  bytes: number;
  sha256: string;
  format: FormatId;
  quality: string;
  verification: ExportVerification;
}

/** Amplitude factor of a gain in decibels. 0 dB is exactly 1. */
export function dbToGain(db: number): number {
  return db === 0 ? 1 : 10 ** (db / 20);
}

/**
 * Gains of the left and right side for a balance setting. The side the sound
 * moves towards stays at exactly 1; the other falls in a straight line to 0.
 * Nothing is added to either side, so panning can never raise the level.
 */
export function panGains(pan: number): [left: number, right: number] {
  return [pan > 0 ? 1 - pan / PAN_MAX : 1, pan < 0 ? 1 + pan / PAN_MAX : 1];
}

/** Raised-cosine fade gain for position i of n: 0 at i = 0, rising to 1 at i = n. */
export function fadeGain(i: number, n: number): number {
  return 0.5 - 0.5 * Math.cos((Math.PI * i) / n);
}

/** Fade lengths that fit a clip of `total` frames: each at most `total`, and shortened in proportion when together they are longer. */
export function fitFades(total: number, fadeIn: number, fadeOut: number): { fadeIn: number; fadeOut: number } {
  let a = Math.min(Math.max(0, fadeIn), total);
  let b = Math.min(Math.max(0, fadeOut), total);
  if (a + b > total) {
    a = Math.floor((total * a) / (a + b));
    b = total - a;
  }
  return { fadeIn: a, fadeOut: b };
}

/**
 * Fade gain of frame `pos` of a clip of `total` frames. The last frame gets the
 * gain of the first frame of an equal fade-in, mirrored. Exactly 1 outside the fades.
 */
export function fadeAt(pos: number, total: number, fadeIn: number, fadeOut: number): number {
  let g = 1;
  if (pos < fadeIn) g *= fadeGain(pos, fadeIn);
  if (pos >= total - fadeOut) g *= fadeGain(total - 1 - pos, fadeOut);
  return g;
}

/**
 * Length in the mix of `sourceFrames` frames of a source: the same frames at the same rate and speed,
 * the nearest whole number to its duration otherwise.
 */
export function clipFrames(sourceFrames: number, sourceRate: number, mixRate: number, speed = 1): number {
  return sourceRate === mixRate && speed === 1 ? sourceFrames : Math.max(1, Math.round((sourceFrames * mixRate) / (sourceRate * speed)));
}

/** The sample rate to read a source at so that resampling it to its own rate shifts it by `pitch` semitones: a whole number. */
export function pitchedRate(sourceRate: number, pitch: number): number {
  return pitch === 0 ? sourceRate : Math.round(sourceRate * 2 ** (pitch / 12));
}

/** A position of the mix carried to another sample rate: the nearest frame. */
export function rescaleFrame(frame: number, fromRate: number, toRate: number): number {
  return fromRate === toRate ? frame : Math.round((frame * toRate) / fromRate);
}

/** Length of a mix whose clips begin at `at` and last `frames`. */
export function mixLength(clips: readonly { at: number; frames: number }[]): number {
  let end = 0;
  for (const c of clips) end = Math.max(end, c.at + c.frames);
  return end;
}
