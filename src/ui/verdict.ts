/** Sentences that report what was measured. Kept apart from the DOM so they can be tested. */
import { FORMATS, type ExportResult, type LoudnessReport, type MediaFacts } from '../../shared/protocol.ts';
import type { MixExportResult, MixRender } from '../../shared/mix.ts';
import { count } from './dom.ts';

/** A level relative to full scale, e.g. 1/65536 -> "-96.3 dBFS". */
export function dbfs(x: number): string {
  return `${(20 * Math.log10(x)).toFixed(1).replace('-', '−')} dBFS`;
}

export interface Verdict {
  /** `ok`: exactly what was asked for. `note`: exact length, values changed as the format implies. `warn`: not the expected length. */
  level: 'ok' | 'note' | 'warn';
  text: string;
}

/** What was encoded and what decoding the file again found. */
interface Checked {
  verification: ExportResult['verification'];
  format: ExportResult['format'];
  quality: string;
  /** Sample rate and channels of what was given to the encoder. */
  rate: number;
  channels: number;
  /** What the file is compared with: "the cut", "the cut with its fades", "the mix". */
  what: string;
  /** The frames given to the encoder, in a sentence about resampling: "source frames", "frames of the mix". */
  unit: string;
}

function checkedVerdict(c: Checked): Verdict {
  const v = c.verification;
  const spec = FORMATS[c.format];
  if (v.decodedFrames !== v.expectedFrames) {
    const d = v.decodedFrames - v.expectedFrames;
    const ms = (Math.abs(d) * 1000) / v.sampleRate;
    return {
      level: 'warn',
      text: `Checked by decoding the file again: it holds ${count(v.decodedFrames)} frames where ${count(v.expectedFrames)} were expected, ${count(Math.abs(d))} ${d > 0 ? 'more' : 'fewer'} (${ms.toFixed(3)} ms).`,
    };
  }
  if (v.compared?.identical) {
    return { level: 'ok', text: `Checked by decoding the file again: all ${count(v.decodedFrames)} frames are identical to ${c.what}.` };
  }
  const length =
    v.sampleRate === c.rate
      ? `it holds ${count(v.decodedFrames)} frames, the exact length`
      : `it holds ${count(v.decodedFrames)} frames at ${count(v.sampleRate)} Hz, the exact length of the ${count(v.inputFrames)} ${c.unit} after resampling from ${count(c.rate)} Hz`;
  if (spec.lossless) {
    const diff = v.compared ? ` Storing it as ${c.quality}-bit changed sample values by at most ${v.compared.maxAbsDiff.toExponential(2)} of full scale (${dbfs(v.compared.maxAbsDiff)}).` : '';
    return { level: 'note', text: `Checked by decoding the file again: ${length}.${diff}` };
  }
  const mixed = v.channels !== c.channels ? ` The file has ${v.channels} channels: the ${c.channels} source channels were mixed down by the encoder.` : '';
  const snr = v.compared?.snrDb != null ? ` Measured against ${c.what}, the signal-to-noise ratio is ${v.compared.snrDb.toFixed(1)} dB.` : '';
  return { level: 'note', text: `Checked by decoding the file again: ${length}. ${spec.label} is lossy, so sample values differ.${snr}${mixed}` };
}

export function exportVerdict(r: ExportResult): Verdict {
  const faded = r.fadeInFrames > 0 || r.fadeOutFrames > 0;
  return checkedVerdict({ verification: r.verification, format: r.format, quality: r.quality, rate: r.sourceSampleRate, channels: r.sourceChannels, what: faded ? 'the cut with its fades' : 'the cut', unit: 'source frames' });
}

/** A gain in decibels with its sign, e.g. "−3.5 dB", "+2.0 dB". */
export function db(x: number): string {
  return `${x < 0 ? '−' : '+'}${Math.abs(x).toFixed(1)} dB`;
}

/** A loudness, e.g. "−14.0 LUFS". */
export function lufs(x: number): string {
  return `${x.toFixed(1).replace('-', '−')} LUFS`;
}

const UNMEASURABLE = 'shorter than 0.4 s or too quiet';

/** The loudness of an exported sample, and what a loudness target did to it. Empty when there is nothing to say. */
export function loudnessNote(l: LoudnessReport): string {
  if (l.lufs === null || l.beforeLufs === null) return l.target === null ? '' : `Its loudness could not be measured (it is ${UNMEASURABLE}), so its level was left as it is.`;
  if (l.target === null) return `Loudness ${lufs(l.lufs)}.`;
  const why = ` The target of ${lufs(l.target)} would push its highest sample above full scale.`;
  if (l.gainDb === 0) return l.limited ? `Loudness ${lufs(l.lufs)}, left as it is.${why}` : `Loudness ${lufs(l.lufs)}: already at the target.`;
  return `${l.gainDb > 0 ? 'Raised' : 'Lowered'} by ${db(l.gainDb).slice(1)}, from ${lufs(l.beforeLufs)} to ${lufs(l.lufs)}.${l.limited ? why : ''}`;
}

/** The loudness of a rendered mix, and what its target asked for. */
export function mixLoudnessNote(r: Pick<MixRender, 'lufs' | 'loudnessTarget' | 'loudnessGainDb'>): string {
  if (r.lufs === null) return r.loudnessTarget === null ? '' : `Its loudness could not be measured (it is ${UNMEASURABLE}), so the loudness target did nothing.`;
  if (r.loudnessTarget === null) return `Loudness ${lufs(r.lufs)}.`;
  return `Loudness ${lufs(r.lufs)}; the target of ${lufs(r.loudnessTarget)} asked for ${r.loudnessGainDb === 0 ? 'no change' : `a gain of ${db(r.loudnessGainDb)}`}.`;
}

/** What "avoid clipping" did and what is above full scale, as measured on a rendered mix. */
export function levelNote(r: Pick<MixRender, 'peak' | 'protectionGainDb' | 'overSamples'>): string {
  const peak = r.peak > 0 ? `Its highest sample is at ${dbfs(r.peak)}.` : 'It is silent.';
  const lowered = r.protectionGainDb < 0 ? ` The whole mix was lowered by ${db(r.protectionGainDb).slice(1)} to keep it below full scale.` : '';
  const over = r.overSamples > 0 ? ` ${count(r.overSamples)} of its samples are above full scale.` : '';
  return peak + lowered + over;
}

export function mixVerdict(r: MixExportResult): Verdict {
  const base = checkedVerdict({ verification: r.verification, format: r.format, quality: r.quality, rate: r.sampleRate, channels: r.channels, what: 'the mix', unit: 'frames of the mix' });
  let text = `${base.text} ${levelNote(r)}`;
  let level = base.level;
  if (r.overSamples > 0) {
    if (r.format === 'wav' && r.quality === 'f32') {
      text += ' A 32-bit float file keeps them as they are; a player or an integer format clips them.';
    } else {
      level = 'warn';
      text += FORMATS[r.format].lossless ? ' In this file they are clipped. Lower the mix gain, or turn on “Avoid clipping”.' : ' A lossy file distorts or clips there. Lower the mix gain, or turn on “Avoid clipping”.';
    }
  }
  return { level, text };
}

/** What the kind of source means for an export. */
export function sourceNote(m: MediaFacts): string {
  if (m.lossless) {
    const bits = m.bitsPerSample ? `${m.bitsPerSample}-bit ` : '';
    const atLeast = m.bitsPerSample && m.bitsPerSample > 16 ? '24-bit or float' : '16-bit or more';
    return `Lossless ${bits}source: a WAV or FLAC export at ${atLeast} is identical to the source over the cut.`;
  }
  return 'Lossy source: a WAV or FLAC export keeps the decoded sound exactly; it cannot restore what the original encoding removed.';
}

/**
 * The host name of the first candidate that is a URL, for showing where a source came from.
 * The page address an extractor reports is free text from another site and need not be a URL.
 */
export function hostOf(...candidates: (string | null | undefined)[]): string {
  for (const c of candidates) {
    if (!c) continue;
    try {
      const host = new URL(c).hostname;
      if (host) return host;
    } catch {
      // try the next one
    }
  }
  return 'a link';
}

/** Largest distance between a typed time and the frame it is rounded to, e.g. "11.3 µs". */
export function roundingBound(sampleRate: number): string {
  return `${(500_000 / sampleRate).toFixed(1)} µs`;
}
