/**
 * The mix timeline: one row per clip, placed by frame of the mix.
 *
 * The whole mix is always in view. A block can be dragged sideways; placing a
 * clip to the frame is done in the list below it, where the time is typed.
 */
import { fadeAt } from '../../shared/mix.ts';
import { formatTime } from '../../shared/time.ts';

export interface TimelineClip {
  id: string;
  sourceId: string;
  /** Frames [start, end) of the source. */
  start: number;
  end: number;
  /** First frame in the mix, and the length there. */
  at: number;
  frames: number;
  label: string;
  /** Amplitude factor, for drawing the wave at the height it will have. */
  gain: number;
  fadeIn: number;
  fadeOut: number;
  /** Drawn from its last frame to its first. */
  reverse: boolean;
}

export interface TimelineOptions {
  canvas: HTMLCanvasElement;
  peaks: (sourceId: string, start: number, end: number, buckets: number, signal: AbortSignal) => Promise<Float32Array>;
  /** A block is being dragged (`done` false) or was dropped (`done` true) with its first frame at `at`. */
  onMove: (id: string, at: number, done: boolean) => void;
  onSeek: (frame: number) => void;
  onPick: (id: string) => void;
}

const RULER = 22;
const ROW = 58;
/** Height of the strip at the top of a block that holds its name; the wave is drawn below it. */
const LABEL = 15;
const PAD = 4;
/** A dragged edge within this many pixels of another edge takes its frame. */
const SNAP_PX = 6;
const TICK_STEPS = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];

export class MixTimeline {
  private readonly o: TimelineOptions;
  private rate = 1;
  private clips: TimelineClip[] = [];
  private picked: string | null = null;
  private playhead = 0;
  private bpm: number | null = null;
  /** Frames across the width of the canvas. */
  private span = 1;
  private drag: { id: string; grab: number; at: number; moved: boolean } | null = null;
  private readonly cache = new Map<string, Float32Array | null>();
  private readonly abort = new AbortController();
  private drawQueued = false;
  private colors = { wave: '#000', block: '#000', edge: '#000', picked: '#000', playhead: '#000', ruler: '#000', line: '#000', ink: '#000' };

  constructor(o: TimelineOptions) {
    this.o = o;
    this.readColors();
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      this.readColors();
      this.draw();
    });
    new ResizeObserver(() => this.draw()).observe(o.canvas);
    this.bind();
  }

  private readColors(): void {
    const css = getComputedStyle(document.documentElement);
    const v = (name: string) => css.getPropertyValue(name).trim();
    this.colors = { wave: v('--wave-sel'), block: v('--sel-bg'), edge: v('--line-strong'), picked: v('--accent'), playhead: v('--playhead'), ruler: v('--muted'), line: v('--line'), ink: v('--ink') };
  }

  /** `bpm`: the mix's tempo, for beat lines and for pulling a dragged clip onto a beat; null for none. */
  set(rate: number, clips: TimelineClip[], picked: string | null, bpm: number | null = null): void {
    this.rate = rate || 1;
    this.bpm = bpm;
    this.clips = clips;
    this.picked = picked;
    if (!this.drag) this.fit();
    this.o.canvas.style.height = `${RULER + Math.max(1, clips.length) * ROW + PAD}px`;
    this.draw();
  }

  setPlayhead(frame: number): void {
    this.playhead = frame;
    this.draw();
  }

  private total(): number {
    let end = 0;
    for (const c of this.clips) end = Math.max(end, c.at + c.frames);
    return end;
  }

  /** Show the whole mix with a little room after it, and never less than a second. */
  private fit(): void {
    this.span = Math.max(this.total() * 1.06, this.rate);
  }

  private width(): number {
    return this.o.canvas.clientWidth || 1;
  }

  private frameToX(frame: number): number {
    return (frame / this.span) * this.width();
  }

  private xToFrame(x: number): number {
    return Math.round((x / this.width()) * this.span);
  }

  private rowAt(y: number): number {
    return Math.floor((y - RULER) / ROW);
  }

  private clipAt(x: number, y: number): TimelineClip | null {
    const c = this.clips[this.rowAt(y)];
    if (!c || y < RULER) return null;
    return x >= this.frameToX(c.at) - 1 && x <= this.frameToX(c.at + c.frames) + 1 ? c : null;
  }

  /** The frame for a dragged clip's start, pulled to a nearby edge of another clip, the start of the mix or the playhead. */
  private snapped(clip: TimelineClip, at: number): number {
    const reach = (SNAP_PX / this.width()) * this.span;
    const targets = [0, this.playhead];
    for (const c of this.clips) if (c.id !== clip.id) targets.push(c.at, c.at + c.frames);
    if (this.bpm) {
      // The beats nearest the clip's start and its end.
      const beat = (this.rate * 60) / this.bpm;
      targets.push(Math.round(Math.round(at / beat) * beat), Math.round(Math.round((at + clip.frames) / beat) * beat));
    }
    let best = at;
    let dist = reach;
    for (const t of targets) {
      for (const candidate of [t, t - clip.frames]) {
        const d = Math.abs(candidate - at);
        if (candidate >= 0 && d < dist) [best, dist] = [candidate, d];
      }
    }
    return best;
  }

  private bind(): void {
    const el = this.o.canvas;
    const pos = (ev: PointerEvent) => {
      const r = el.getBoundingClientRect();
      return { x: ev.clientX - r.left, y: ev.clientY - r.top };
    };
    el.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      const { x, y } = pos(ev);
      const clip = this.clipAt(x, y);
      if (!clip) {
        this.o.onSeek(Math.max(0, Math.min(this.xToFrame(x), this.total())));
        return;
      }
      el.setPointerCapture(ev.pointerId);
      this.drag = { id: clip.id, grab: this.xToFrame(x) - clip.at, at: clip.at, moved: false };
      this.o.onPick(clip.id);
    });
    el.addEventListener('pointermove', (ev) => {
      const { x, y } = pos(ev);
      const d = this.drag;
      if (!d) {
        el.style.cursor = this.clipAt(x, y) ? 'grab' : 'pointer';
        return;
      }
      const clip = this.clips.find((c) => c.id === d.id);
      if (!clip) return;
      let at = Math.max(0, this.xToFrame(Math.max(0, Math.min(x, this.width()))) - d.grab);
      if (!ev.altKey) at = this.snapped(clip, at);
      if (at === d.at) return;
      d.at = at;
      d.moved = true;
      el.style.cursor = 'grabbing';
      this.o.onMove(d.id, at, false);
    });
    const end = (ev: PointerEvent) => {
      const d = this.drag;
      if (!d) return;
      this.drag = null;
      if (el.hasPointerCapture(ev.pointerId)) el.releasePointerCapture(ev.pointerId);
      el.style.cursor = 'grab';
      if (d.moved) this.o.onMove(d.id, d.at, true);
      this.fit();
      this.draw();
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }

  /** The wave of a clip at about one value per pixel; fetched once per clip and width class. */
  private peaksOf(c: TimelineClip, px: number): Float32Array | null {
    const span = c.end - c.start;
    let buckets = 64;
    while (buckets < px && buckets < 2048) buckets *= 2;
    buckets = Math.min(buckets, span);
    const key = `${c.sourceId}:${c.start}:${c.end}:${buckets}`;
    const have = this.cache.get(key);
    if (have !== undefined) return have;
    this.cache.set(key, null);
    this.o
      .peaks(c.sourceId, c.start, c.end, buckets, this.abort.signal)
      .then((data) => {
        this.cache.set(key, data);
        this.draw();
      })
      .catch(() => this.cache.delete(key));
    return null;
  }

  private draw(): void {
    if (this.drawQueued) return;
    this.drawQueued = true;
    requestAnimationFrame(() => {
      this.drawQueued = false;
      this.paint();
    });
  }

  private paint(): void {
    const el = this.o.canvas;
    const w = this.width();
    const h = el.clientHeight || 1;
    const dpr = window.devicePixelRatio || 1;
    if (el.width !== Math.round(w * dpr) || el.height !== Math.round(h * dpr)) {
      el.width = Math.round(w * dpr);
      el.height = Math.round(h * dpr);
    }
    const g = el.getContext('2d');
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    g.font = '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    g.textBaseline = 'middle';

    // ruler
    const seconds = this.span / this.rate;
    const step = TICK_STEPS.find((s) => (s / seconds) * w >= 84) ?? 600;
    g.fillStyle = this.colors.ruler;
    g.strokeStyle = this.colors.line;
    g.lineWidth = 1;
    if (this.bpm) {
      // Beat lines, heavier every fourth; thinned out when they would crowd.
      const beat = (this.rate * 60) / this.bpm;
      const px = (beat / this.span) * w;
      let every = 1;
      while (px * every < 7) every *= every < 4 ? 2 : 2;
      for (let k = 0; k * beat <= this.span; k += every) {
        const x = Math.round(this.frameToX(Math.round(k * beat)));
        const bar = k % 4 === 0;
        if (!bar && every > 1) continue;
        g.fillStyle = bar ? this.colors.edge : this.colors.line;
        g.fillRect(x, RULER, 1, h - RULER);
      }
      g.fillStyle = this.colors.ruler;
    }
    for (let i = 0; i * step <= seconds; i++) {
      const x = Math.round(((i * step) / seconds) * w) + 0.5;
      g.beginPath();
      g.moveTo(x, RULER - 6);
      // With beat lines below, the time marks stay in the ruler.
      g.lineTo(x, this.bpm ? RULER : h);
      g.stroke();
      g.fillText(formatTime(Math.round(i * step * this.rate), this.rate, step < 1 ? 3 : 0), x + 4, RULER / 2);
    }

    for (const [i, c] of this.clips.entries()) {
      const top = RULER + i * ROW + PAD;
      const height = ROW - PAD;
      const x0 = this.frameToX(c.at);
      const x1 = Math.max(x0 + 2, this.frameToX(c.at + c.frames));
      g.fillStyle = this.colors.block;
      g.fillRect(x0, top, x1 - x0, height);

      const peaks = this.peaksOf(c, x1 - x0);
      if (peaks) {
        const buckets = peaks.length / 2;
        const half = (height - LABEL) / 2 - 2;
        const mid = top + LABEL + half + 1;
        g.fillStyle = this.colors.wave;
        const first = Math.max(0, Math.floor(x0));
        const last = Math.min(w, Math.ceil(x1));
        for (let x = first; x < last; x++) {
          const t = Math.min(1, Math.max(0, (x + 0.5 - x0) / (x1 - x0)));
          const b = Math.min(buckets - 1, Math.floor((c.reverse ? 1 - t : t) * buckets));
          const k = c.gain * fadeAt(Math.min(c.frames - 1, Math.floor(t * c.frames)), c.frames, c.fadeIn, c.fadeOut);
          const lo = Math.max(-1, Math.min(1, peaks[b * 2]! * k));
          const hi = Math.max(-1, Math.min(1, peaks[b * 2 + 1]! * k));
          g.fillRect(x, mid - hi * half, 1, Math.max(1, (hi - lo) * half));
        }
      }

      g.strokeStyle = c.id === this.picked ? this.colors.picked : this.colors.edge;
      g.lineWidth = c.id === this.picked ? 2 : 1;
      g.strokeRect(x0 + 0.5, top + 0.5, x1 - x0 - 1, height - 1);

      g.save();
      g.beginPath();
      g.rect(x0, top, Math.max(x1 - x0, 0), height);
      g.clip();
      g.fillStyle = this.colors.ink;
      g.fillText(c.label, x0 + 6, top + LABEL / 2 + 1);
      g.restore();
    }

    const px = Math.round(this.frameToX(this.playhead)) + 0.5;
    g.strokeStyle = this.colors.playhead;
    g.lineWidth = 1.5;
    g.beginPath();
    g.moveTo(px, 0);
    g.lineTo(px, h);
    g.stroke();
  }
}
