/**
 * Changing the speed of audio without changing its pitch (time-stretching).
 *
 * ffmpeg's `atempo` was measured first and not used: fed clicks at known
 * frames it moved them 12 to 20 ms early, even at a ratio of 1, and dropped
 * the last 1024 frames. For placing beats that is too much, so the stretch is
 * done here, where the timing is known by construction.
 *
 * The method is WSOLA (waveform-similarity overlap-add). The output is built
 * from 40 ms pieces of the input, each faded in and out (a Hann window) and
 * laid three quarters over the one before, so that their weights always add
 * up to the same sum. Three quarters, not half: with half, a short attack that
 * falls where two pieces meet is nearly lost when the audio is sped up.
 * The piece for output time t is taken from input time t x speed, give or
 * take up to 10 ms: within that reach the position is chosen where the input
 * best continues the piece before it, which keeps periodic sounds in phase.
 *
 * What this guarantees and what it does not:
 *   - Length: exactly the frames asked for.
 *   - Timing: a sound at input time x is heard at x / speed, within
 *     `timingBound`: 10 ms / speed, plus 10 ms x |1 - 1 / speed|. That is
 *     12 ms at speeds of 0.9 and 1.1, and usually much less.
 *   - Pitch: unchanged.
 *   - The samples are new: nothing here is exact to the source. Sharp attacks
 *     can be softened or doubled, more so the further the speed is from 1.
 */

/** Length of one piece, in seconds. */
export const PIECE_SECONDS = 0.04;
/** How far from its ideal position a piece may be taken, in seconds. */
export const REACH_SECONDS = 0.01;

/**
 * The furthest, in output frames, that a sound can be from where the speed puts it: the reach as it
 * appears in the output, plus the drift of a copy a quarter piece from the centre of its piece.
 */
export function timingBound(sampleRate: number, speed: number): number {
  return (sampleRate * REACH_SECONDS) / speed + ((sampleRate * PIECE_SECONDS) / 4) * Math.abs(1 - 1 / speed);
}

/**
 * Stretch interleaved samples to `outFrames` frames: output frame j holds what
 * the input holds near frame j x speed. `speed` above 1 is faster and shorter.
 * Pauses now and then so that a long stretch does not hold up the server.
 */
export async function stretch(input: Float32Array, channels: number, sampleRate: number, speed: number, outFrames: number, signal?: AbortSignal): Promise<Float32Array> {
  const inFrames = Math.floor(input.length / channels);
  const out = new Float32Array(outFrames * channels);
  if (inFrames === 0 || outFrames === 0) return out;
  const hop = Math.max(4, Math.round((sampleRate * PIECE_SECONDS) / 4));
  const n = hop * 4;
  const half = hop * 2;
  const reach = Math.max(1, Math.round(sampleRate * REACH_SECONDS));
  const win = new Float64Array(n);
  // Four of these, a quarter apart, add up to 2: hence the half.
  for (let i = 0; i < n; i++) win[i] = 0.5 * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n));

  // One channel to compare on: the sum of the channels.
  const mono = new Float32Array(inFrames);
  for (let i = 0; i < inFrames; i++) {
    let s = 0;
    for (let c = 0; c < channels; c++) s += input[i * channels + c]!;
    mono[i] = s;
  }
  const at = (i: number) => (i >= 0 && i < inFrames ? mono[i]! : 0);

  /** How well the input from `a` matches the input from `b` over the first half of a piece, comparing every `step`-th frame. */
  const similarity = (a: number, b: number, step: number): number => {
    let xy = 0;
    let xx = 0;
    let yy = 0;
    for (let i = 0; i < half; i += step) {
      const x = at(a + i);
      const y = at(b + i);
      xy += x * y;
      xx += x * x;
      yy += y * y;
    }
    return xx === 0 || yy === 0 ? 0 : xy / Math.sqrt(xx * yy);
  };

  const coarse = Math.max(1, Math.floor(sampleRate / 11025));
  let previous = 0;
  for (let m = 0; (m - 3) * hop < outFrames; m++) {
    if (m % 64 === 63) {
      await new Promise((resolve) => setImmediate(resolve));
      signal?.throwIfAborted();
    }
    // Piece m lies on output frames [dest, dest + n) and is centred on dest + half. It is taken so that its
    // centre holds the input at that output time x speed.
    const dest = (m - 3) * hop;
    const ideal = Math.round((dest + half) * speed) - half;
    let from = ideal;
    // The first pieces of a slowed clip and the last of a quickened one would reach outside the input and
    // fade its edge: they are taken so that the clip's first and last frames are the input's.
    const first = dest;
    const last = inFrames - outFrames + dest;
    if (m <= 3 && ideal < first) from = first;
    else if (dest + n > outFrames && ideal > last) from = last;
    else if (m > 0) {
      // What would follow the piece before without a seam.
      const natural = previous + hop;
      if (natural !== ideal) {
        let best = -Infinity;
        for (let d = -reach; d <= reach; d += coarse) {
          // Ties go to the position nearest the ideal one.
          const s = similarity(ideal + d, natural, coarse) - Math.abs(d) * 1e-9;
          if (s > best) [best, from] = [s, ideal + d];
        }
        if (coarse > 1) {
          const centre = from;
          best = -Infinity;
          for (let d = -coarse + 1; d < coarse; d++) {
            const p = centre + d;
            if (Math.abs(p - ideal) > reach) continue;
            const s = similarity(p, natural, 1);
            if (s > best) [best, from] = [s, p];
          }
        }
      }
    }
    previous = from;
    for (let i = 0; i < n; i++) {
      const o = dest + i;
      const src = from + i;
      if (o < 0 || o >= outFrames || src < 0 || src >= inFrames) continue;
      const w = win[i]!;
      for (let c = 0; c < channels; c++) out[o * channels + c]! += input[src * channels + c]! * w;
    }
  }
  return out;
}
