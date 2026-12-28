/** Types and constants shared by the server and the page. */
import type { BeatGrid } from './beats.ts';

export type SourceState = 'fetching' | 'probing' | 'decoding' | 'indexing' | 'ready' | 'error';

export interface MediaFacts {
  /** ffmpeg's short codec name of the audio stream that was decoded, e.g. `opus`, `aac`, `flac`. */
  codec: string;
  container: string;
  sampleRate: number;
  channels: number;
  channelLayout: string | null;
  /** Bits per sample of an integer PCM or lossless source; null for lossy codecs. */
  bitsPerSample: number | null;
  /** True when the codec stores samples without loss (FLAC, ALAC, PCM, ...). */
  lossless: boolean;
  bitRate: number | null;
  /** Start time of the audio stream in its container, microseconds. */
  startTimeUs: number;
}

export interface SourceInfo {
  id: string;
  createdAt: number;
  origin:
    | { kind: 'url'; url: string }
    | { kind: 'file'; name: string }
    /** A part separated out of another source by a model: `of` is that source's title. */
    | { kind: 'stem'; of: string; stem: string; model: string };
  state: SourceState;
  /** 0..1 within the current state, or null when unknown. */
  progress: number | null;
  error: string | null;
  title: string;
  uploader: string | null;
  /** The page the audio came from, as the extractor reports it. */
  webpageUrl: string | null;
  media: MediaFacts | null;
  /** Decoded length in frames (one frame = one sample per channel). */
  frames: number;
  /** Bytes this source holds on disk. */
  diskBytes: number;
  /** The beat grid kept with this source, or null. */
  grid: BeatGrid | null;
  /** Ranges saved by name, to come back to. */
  ranges: SavedRange[];
}

/** A named range of a source. */
export interface SavedRange {
  /** Chosen by the page; unique within the source. */
  id: string;
  name: string;
  /** First frame, and one past the last. */
  start: number;
  end: number;
}

export const MAX_SAVED_RANGES = 200;
/** Longest name of a saved range or a saved mix. */
export const MAX_NAME_LENGTH = 80;

/** A name as it is kept: trimmed, with runs of white space as one space. Null when nothing is left or it is too long. */
export function cleanName(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const name = v.replace(/\s+/g, ' ').trim();
  return name.length >= 1 && name.length <= MAX_NAME_LENGTH ? name : null;
}

/** What estimating the tempo of a stretch found. */
export interface TempoResult {
  /** Null when no steady beat was found. */
  estimate: null | {
    bpm: number;
    /** Frame of the first beat at or after the start of the stretch. */
    anchor: number;
    /** 0 to 1: how regularly the onsets repeat at this tempo. */
    confidence: number;
  };
  /** The stretch that was analysed. */
  start: number;
  end: number;
}

export const FORMAT_IDS = ['wav', 'flac', 'mp3', 'm4a', 'opus'] as const;
export type FormatId = (typeof FORMAT_IDS)[number];

export interface FormatSpec {
  label: string;
  ext: string;
  lossless: boolean;
  qualities: readonly { id: string; label: string }[];
  defaultQuality: string;
  note: string;
}

export const FORMATS: Record<FormatId, FormatSpec> = {
  wav: {
    label: 'WAV',
    ext: 'wav',
    lossless: true,
    qualities: [
      { id: '16', label: '16-bit' },
      { id: '24', label: '24-bit' },
      { id: 'f32', label: '32-bit float (the decoded samples, unchanged)' },
    ],
    defaultQuality: '24',
    note: 'Uncompressed. Opens everywhere.',
  },
  flac: {
    label: 'FLAC',
    ext: 'flac',
    lossless: true,
    qualities: [
      { id: '16', label: '16-bit' },
      { id: '24', label: '24-bit' },
    ],
    defaultQuality: '24',
    note: 'Lossless and about half the size of WAV.',
  },
  mp3: {
    label: 'MP3',
    ext: 'mp3',
    lossless: false,
    qualities: [
      { id: '320', label: '320 kbit/s' },
      { id: 'v0', label: 'VBR V0 (about 245 kbit/s)' },
      { id: '192', label: '192 kbit/s' },
    ],
    defaultQuality: '320',
    note: 'Lossy. Plays on anything.',
  },
  m4a: {
    label: 'M4A (AAC)',
    ext: 'm4a',
    lossless: false,
    qualities: [
      { id: '256', label: '256 kbit/s' },
      { id: '192', label: '192 kbit/s' },
      { id: '128', label: '128 kbit/s' },
    ],
    defaultQuality: '256',
    note: 'Lossy. The format iPhone ringtones use.',
  },
  opus: {
    label: 'Opus',
    ext: 'opus',
    lossless: false,
    qualities: [
      { id: '160', label: '160 kbit/s' },
      { id: '128', label: '128 kbit/s' },
      { id: '96', label: '96 kbit/s' },
    ],
    defaultQuality: '160',
    note: 'Lossy. Always 48 kHz: other sample rates are resampled.',
  },
};

export interface ExportRequest {
  /** First frame of the sample. */
  start: number;
  /** One past the last frame of the sample. */
  end: number;
  format: FormatId;
  quality: string;
  fadeInMs: number;
  fadeOutMs: number;
  /** File name without extension; the server removes characters a file name cannot hold. */
  name: string;
  /** Bring the sample to this integrated loudness, in LUFS, with one gain for all of it. Null leaves the level as it is. */
  loudnessTarget: number | null;
}

/** Quietest and loudest loudness that can be asked for, in LUFS. */
export const LOUDNESS_MIN = -40;
export const LOUDNESS_MAX = -5;

/** Loudness and level of the audio given to the encoder, as measured. */
export interface LoudnessReport {
  /** Integrated loudness (EBU R128) in LUFS, to one decimal. Null when the audio is shorter than 0.4 s or too quiet to measure. */
  lufs: number | null;
  /** Highest absolute sample, full scale = 1. */
  peak: number;
  /** The loudness asked for, or null. */
  target: number | null;
  /** Gain applied to reach the target, in dB. 0 when nothing was changed. */
  gainDb: number;
  /** The gain was held back so that the highest sample stays at −0.1 dBFS. */
  limited: boolean;
  /** Loudness before the gain. Equal to `lufs` when nothing was changed. */
  beforeLufs: number | null;
}

export interface ExportVerification {
  /** Frames the encoder was given. */
  inputFrames: number;
  /** Sample rate of the written file. */
  sampleRate: number;
  channels: number;
  /** Frames expected in the file (inputFrames, or its length at the file's sample rate). */
  expectedFrames: number;
  /** Frames found by decoding the written file. */
  decodedFrames: number;
  /** Sample-by-sample comparison with what was encoded; null when the file's rate or channels differ. */
  compared: null | {
    identical: boolean;
    /** Largest absolute difference, full scale = 1. */
    maxAbsDiff: number;
    /** Signal-to-noise ratio in dB; null when identical or the signal is silent. */
    snrDb: number | null;
  };
}

export interface ExportResult {
  id: string;
  filename: string;
  bytes: number;
  sha256: string;
  format: FormatId;
  quality: string;
  start: number;
  end: number;
  sourceSampleRate: number;
  sourceChannels: number;
  fadeInFrames: number;
  fadeOutFrames: number;
  loudness: LoudnessReport;
  verification: ExportVerification;
}

export interface Health {
  ok: true;
  version: string;
  ffmpeg: string;
  /** Set when this ffmpeg is older than the one the accuracy tests pass with. */
  ffmpegNote: string | null;
  ytdlp: string | null;
  /** True when Demucs is installed, so sources can be separated into stems. */
  demucs: boolean;
  maxSourceSeconds: number;
  dataDir: string;
}

/** What a source is separated into. */
export const STEM_CHOICES = {
  all: { label: 'Vocals, drums, bass, other', stems: ['vocals', 'drums', 'bass', 'other'] },
  vocals: { label: 'Vocals and everything else', stems: ['vocals', 'no_vocals'] },
} as const;
export type StemChoice = keyof typeof STEM_CHOICES;
/** How a stem is called in a title. */
export const STEM_NAMES: Record<string, string> = { vocals: 'vocals', drums: 'drums', bass: 'bass', other: 'other', no_vocals: 'no vocals' };

/** The model works at this rate, in stereo; so do the stems it gives. */
export const STEM_RATE = 44100;
export const STEM_MODEL = 'htdemucs';
/** Longest source that is separated, in seconds. */
export const MAX_STEM_SECONDS = 900;
export const STEM_INSTALL = 'uv tool install demucs --with numpy --with soundfile';

/** A separation, from the request until its stems are loaded as sources. */
export interface StemJob {
  id: string;
  sourceId: string;
  choice: StemChoice;
  /** preparing: the source is written out for the model. separating: the model runs. loading: its stems become sources. */
  state: 'preparing' | 'separating' | 'loading' | 'done' | 'error';
  /** 0..1 while separating, else null. */
  progress: number | null;
  error: string | null;
  /** The stems, as sources, once done; in the order of the choice. */
  sources: SourceInfo[];
  /**
   * Measured once done: level of (sum of the stems - what the model was given), relative to
   * what it was given, in dB. Null when that was silence, or when nothing is left (`sumExact`).
   */
  residualDb: number | null;
  /** True when the stems add back up to what the model was given, sample for sample. */
  sumExact: boolean;
  /** True when the source had to be converted to 44,100 Hz stereo for the model. */
  converted: boolean;
  /** Seconds the model took. */
  seconds: number | null;
}

/** Browsers yt-dlp can read a login from. */
export const COOKIE_BROWSERS = ['chrome', 'safari', 'firefox', 'edge', 'brave', 'chromium'] as const;
export type CookieBrowser = (typeof COOKIE_BROWSERS)[number];

/** Frames per entry of the stored waveform index. */
export const PEAK_BLOCK = 256;

/** Longest selection the page fetches as raw samples for exact playback. */
export const MAX_PREVIEW_SECONDS = 600;
