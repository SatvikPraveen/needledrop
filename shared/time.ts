/**
 * Time and sample arithmetic shared by the server and the page.
 *
 * A position in a source is a FRAME index: one frame is one sample per channel.
 * Frames are integers, so a selection has no rounding of its own. Times exist
 * only at the edges: what the user types, and what is shown.
 *
 * Typed times are parsed from their digits into whole microseconds (no
 * floating-point parse of "190.25"), then rounded to the nearest frame. The
 * rounding error is at most half a frame: 11.3 microseconds at 44.1 kHz.
 */

const US_PER_S = 1_000_000;

/** Largest time accepted, in microseconds (99 h 59 min 59.999999 s). */
const MAX_US = (99 * 3600 + 59 * 60 + 60) * US_PER_S - 1;

/** "250" -> 250000, "5" -> 500000, "1234567" -> 123456 (digits past microseconds are dropped). */
function fractionToUs(digits: string): number {
  return Number((digits + '000000').slice(0, 6));
}

/**
 * Parse a time into whole microseconds, or null if it is not a time.
 *
 * Accepted: `3:10`, `3:10.25`, `1:02:03.500`, `190`, `190.25`, `190.25s`,
 * `250ms`, `3m10s`, `1h2m3.5s`, and `,` as the decimal mark. Minutes and
 * seconds after a colon must be below 60.
 */
export function parseTime(text: string): number | null {
  const t = text.trim().toLowerCase().replace(/,/g, '.').replace(/\s+/g, '');
  if (t === '') return null;

  let m = /^(\d+)(?:\.(\d+))?ms$/.exec(t);
  if (m) {
    // Milliseconds with a fraction: 3 more digits reach microseconds.
    const whole = Number(m[1]);
    const frac = Number(((m[2] ?? '') + '000').slice(0, 3));
    return bound(whole * 1000 + frac);
  }

  m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)(?:\.(\d+))?s)?$/.exec(t);
  if (m && (m[1] !== undefined || m[2] !== undefined || m[3] !== undefined) && /[hm]/.test(t)) {
    const h = Number(m[1] ?? 0);
    const min = Number(m[2] ?? 0);
    const s = Number(m[3] ?? 0);
    return bound((h * 3600 + min * 60 + s) * US_PER_S + fractionToUs(m[4] ?? ''));
  }

  m = /^(\d+)(?:\.(\d*))?s?$/.exec(t) ?? /^()\.(\d+)s?$/.exec(t);
  if (m) return bound(Number(m[1] || 0) * US_PER_S + fractionToUs(m[2] ?? ''));

  m = /^(?:(\d+):)?(\d+):(\d+)(?:\.(\d*))?$/.exec(t);
  if (m) {
    const h = Number(m[1] ?? 0);
    const min = Number(m[2]);
    const s = Number(m[3]);
    if (s >= 60 || (m[1] !== undefined && min >= 60)) return null;
    return bound((h * 3600 + min * 60 + s) * US_PER_S + fractionToUs(m[4] ?? ''));
  }
  return null;
}

function bound(us: number): number | null {
  return Number.isSafeInteger(us) && us >= 0 && us <= MAX_US ? us : null;
}

/** Nearest frame to a time in microseconds. Exact in doubles: us * rate stays far below 2^53. */
export function usToFrame(us: number, sampleRate: number): number {
  return Math.round((us * sampleRate) / US_PER_S);
}

/** Frame position in seconds (a double; exact enough for display and for scheduling playback). */
export function frameToSeconds(frame: number, sampleRate: number): number {
  return frame / sampleRate;
}

/** Whole frames in a number of milliseconds, at least one for any positive duration. */
export function msToFrames(ms: number, sampleRate: number): number {
  if (ms <= 0) return 0;
  return Math.max(1, Math.round((ms * sampleRate) / 1000));
}

/**
 * `m:ss.mmm`, or `h:mm:ss.mmm` from one hour. The frame is rounded to the
 * nearest unit of the last shown digit (milliseconds by default).
 * `decimals` may be 0, 3 or 6.
 */
export function formatTime(frame: number, sampleRate: number, decimals: 0 | 3 | 6 = 3): string {
  const unit = 10 ** decimals;
  const total = Math.round((Math.max(0, frame) * unit) / sampleRate);
  const frac = total % unit;
  const secs = Math.floor(total / unit);
  const s = secs % 60;
  const m = Math.floor(secs / 60) % 60;
  const h = Math.floor(secs / 3600);
  const tail = decimals === 0 ? '' : '.' + String(frac).padStart(decimals, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}${tail}` : `${m}:${ss}${tail}`;
}

/** A duration for file names: `3m10.000s`. */
export function formatTimeForName(frame: number, sampleRate: number): string {
  const total = Math.round((Math.max(0, frame) * 1000) / sampleRate);
  const ms = total % 1000;
  const secs = Math.floor(total / 1000);
  const h = Math.floor(secs / 3600);
  const m = Math.floor(secs / 60) % 60;
  const s = secs % 60;
  return `${h > 0 ? `${h}h` : ''}${m}m${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}s`;
}

/** Whether a frame sits exactly on a millisecond boundary at this sample rate. */
export function isOnMillisecond(frame: number, sampleRate: number): boolean {
  return (frame * 1000) % sampleRate === 0;
}
