/**
 * A beat grid: a steady tempo and the frame of one beat.
 *
 * The grid is an aid for placing edges, not a measurement of the audio: it
 * assumes the tempo does not change. Each beat is the frame nearest to its
 * exact time, worked out from the anchor every time, so beats never drift.
 */
export interface BeatGrid {
  /** Beats per minute. */
  bpm: number;
  /** Frame of a beat that starts a bar. */
  anchor: number;
  /** Beats in a bar. */
  beatsPerBar: number;
}

export const BPM_MIN = 30;
export const BPM_MAX = 300;
export const BEATS_PER_BAR_MAX = 16;

/** Length of one beat in frames. Not a whole number in general. */
export function beatPeriod(bpm: number, sampleRate: number): number {
  return (sampleRate * 60) / bpm;
}

/** Frame of beat `k` (any integer; beat 0 is the anchor). */
export function beatFrame(grid: BeatGrid, sampleRate: number, k: number): number {
  return Math.round(grid.anchor + k * beatPeriod(grid.bpm, sampleRate));
}

/** Index of the beat nearest to `frame`. */
export function nearestBeat(grid: BeatGrid, sampleRate: number, frame: number): number {
  return Math.round((frame - grid.anchor) / beatPeriod(grid.bpm, sampleRate));
}

/** Index of the first beat at or after `frame`. */
export function firstBeatFrom(grid: BeatGrid, sampleRate: number, frame: number): number {
  let k = Math.ceil((frame - grid.anchor) / beatPeriod(grid.bpm, sampleRate));
  // Rounding each beat to a frame can put the beat before on `frame` itself, or this one just before it.
  while (beatFrame(grid, sampleRate, k - 1) >= frame) k--;
  while (beatFrame(grid, sampleRate, k) < frame) k++;
  return k;
}

/** True when beat `k` starts a bar. */
export function startsBar(grid: BeatGrid, k: number): boolean {
  return ((k % grid.beatsPerBar) + grid.beatsPerBar) % grid.beatsPerBar === 0;
}

/** A grid as sent by the page, checked. Returns null for null; throws a sentence for anything that does not hold. */
export function checkGrid(v: unknown, frames: number): BeatGrid | null {
  if (v === null || v === undefined) return null;
  const g = v as Record<string, unknown>;
  const bpm = g['bpm'];
  const anchor = g['anchor'];
  const beatsPerBar = g['beatsPerBar'] ?? 4;
  if (typeof bpm !== 'number' || !(bpm >= BPM_MIN && bpm <= BPM_MAX)) throw new Error(`The tempo must be between ${BPM_MIN} and ${BPM_MAX} beats per minute.`);
  if (typeof anchor !== 'number' || !Number.isSafeInteger(anchor) || anchor < 0 || anchor > frames) throw new Error('The first beat must be a frame of the source.');
  if (typeof beatsPerBar !== 'number' || !Number.isInteger(beatsPerBar) || beatsPerBar < 1 || beatsPerBar > BEATS_PER_BAR_MAX) throw new Error(`A bar has between 1 and ${BEATS_PER_BAR_MAX} beats.`);
  return { bpm, anchor, beatsPerBar };
}
