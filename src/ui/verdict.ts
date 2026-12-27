/** Sentences that report what was measured. Kept apart from the DOM so they can be tested. */
import { FORMATS, type ExportResult, type MediaFacts } from '../../shared/protocol.ts';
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

export function exportVerdict(r: ExportResult): Verdict {
  const v = r.verification;
  const spec = FORMATS[r.format];
  const faded = r.fadeInFrames > 0 || r.fadeOutFrames > 0;
  const what = faded ? 'the cut with its fades' : 'the cut';
  if (v.decodedFrames !== v.expectedFrames) {
    const d = v.decodedFrames - v.expectedFrames;
    const ms = (Math.abs(d) * 1000) / v.sampleRate;
    return {
      level: 'warn',
      text: `Checked by decoding the file again: it holds ${count(v.decodedFrames)} frames where ${count(v.expectedFrames)} were expected, ${count(Math.abs(d))} ${d > 0 ? 'more' : 'fewer'} (${ms.toFixed(3)} ms).`,
    };
  }
  if (v.compared?.identical) {
    return { level: 'ok', text: `Checked by decoding the file again: all ${count(v.decodedFrames)} frames are identical to ${what}.` };
  }
  const length =
    v.sampleRate === r.sourceSampleRate
      ? `it holds ${count(v.decodedFrames)} frames, the exact length`
      : `it holds ${count(v.decodedFrames)} frames at ${count(v.sampleRate)} Hz, the exact length of the ${count(v.inputFrames)} source frames after resampling from ${count(r.sourceSampleRate)} Hz`;
  if (spec.lossless) {
    const diff = v.compared ? ` Storing it as ${r.quality}-bit changed sample values by at most ${v.compared.maxAbsDiff.toExponential(2)} of full scale (${dbfs(v.compared.maxAbsDiff)}).` : '';
    return { level: 'note', text: `Checked by decoding the file again: ${length}.${diff}` };
  }
  const mixed = v.channels !== r.sourceChannels ? ` The file has ${v.channels} channels: the ${r.sourceChannels} source channels were mixed down by the encoder.` : '';
  const snr = v.compared?.snrDb != null ? ` Measured against ${what}, the signal-to-noise ratio is ${v.compared.snrDb.toFixed(1)} dB.` : '';
  return { level: 'note', text: `Checked by decoding the file again: ${length}. ${spec.label} is lossy, so sample values differ.${snr}${mixed}` };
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
