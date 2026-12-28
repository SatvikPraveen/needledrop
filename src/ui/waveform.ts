/**
 * The two waveform views: an overview of the whole source and a detail view
 * that zooms from the whole source down to single samples.
 *
 * Positions are frames. The detail view is described by the frame at its left
 * edge and the number of frames per CSS pixel; everything drawn or picked goes
 * through xToFrame / frameToX, so what the pointer selects is the frame under it.
 */
import { beatFrame, beatPeriod, firstBeatFrom, nearestBeat, startsBar, type BeatGrid } from '../../shared/beats.ts';
import { formatTime } from '../../shared/time.ts';

export interface Selection {
  /** First frame. */
  start: number;
  /** One past the last frame. */
  end: number;
}

export interface WaveformOptions {
  detail: HTMLCanvasElement;
  overview: HTMLCanvasElement;
  peaks: (start: number, end: number, buckets: number, signal: AbortSignal) => Promise<Float32Array>;
  onSelect: (sel: Selection) => void;
  onSeek: (frame: number) => void;
  onHover: (frame: number | null) => void;
}

interface Peaks {
  start: number;
  end: number;
  buckets: number;
  data: Float32Array;
}

const RULER = 22;
const EDGE_GRAB = 7;
/** An edge dragged within this many CSS pixels of a beat takes the beat's frame, when snapping is on. */
const BEAT_SNAP_PX = 8;
/** Beat lines closer together than this are not drawn. */
const MIN_BEAT_PX = 7;
/** Closest zoom: this many CSS pixels per frame. */
const MAX_PX_PER_FRAME = 16;
const TICK_STEPS = [0.0001, 0.0002, 0.0005, 0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600];

export class Waveform {
  private readonly o: WaveformOptions;
  private frames = 0;
  private rate = 1;
  private sel: Selection | null = null;
  private playhead = 0;
  /** Frame at the left edge of the detail view (may be fractional). */
  private left = 0;
  /** Frames per CSS pixel in the detail view. */
  private fpp = 1;
  /** Vertical magnification of the detail view, for reading quiet passages. Drawing only. */
  private gain = 1;
  private grid: BeatGrid | null = null;
  private snapToBeats = false;
  private detailPeaks: Peaks | null = null;
  private overviewPeaks: Peaks | null = null;
  private detailAbort: AbortController | null = null;
  private drawQueued = false;
  private fetchQueued = false;
  private colors = { wave: '#000', waveSel: '#000', selBg: '#000', edge: '#000', playhead: '#000', ruler: '#000', line: '#000', window: '#000', mid: '#000' };

  constructor(o: WaveformOptions) {
    this.o = o;
    this.readColors();
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      this.readColors();
      this.draw();
    });
    new ResizeObserver(() => this.resized()).observe(o.detail);
    this.bindDetail();
    this.bindOverview();
  }

  private readColors(): void {
    const css = getComputedStyle(document.documentElement);
    const v = (name: string) => css.getPropertyValue(name).trim();
    this.colors = {
      wave: v('--wave'),
      waveSel: v('--wave-sel'),
      selBg: v('--sel-bg'),
      edge: v('--accent'),
      playhead: v('--playhead'),
      ruler: v('--muted'),
      line: v('--line'),
      window: v('--ink'),
      mid: v('--line-strong'),
    };
  }

  setSource(frames: number, sampleRate: number): void {
    this.frames = frames;
    this.rate = sampleRate;
    this.sel = null;
    this.playhead = 0;
    this.gain = 1;
    this.detailPeaks = null;
    this.overviewPeaks = null;
    this.fitAll();
    void this.loadOverview();
  }

  setSelection(sel: Selection | null): void {
    this.sel = sel;
    this.draw();
  }

  /** Move the playhead; with `follow`, page the view when it leaves the visible range. */
  /** The beat grid to draw, and whether a dragged edge takes the frame of a nearby beat (Alt lets it go free). */
  setGrid(grid: BeatGrid | null, snap: boolean): void {
    this.grid = grid;
    this.snapToBeats = snap;
    this.draw();
  }

  setPlayhead(frame: number, follow = false): void {
    this.playhead = frame;
    if (follow) {
      const visible = this.width() * this.fpp;
      if (frame < this.left || frame >= this.left + visible) this.setView(frame - visible * 0.05, this.fpp);
    }
    this.draw();
  }

  private width(): number {
    return this.o.detail.clientWidth || 1;
  }

  private minFpp(): number {
    return 1 / MAX_PX_PER_FRAME;
  }

  private maxFpp(): number {
    return Math.max(this.minFpp(), this.frames / this.width());
  }

  private setView(left: number, fpp: number): void {
    this.fpp = Math.min(this.maxFpp(), Math.max(this.minFpp(), fpp));
    const visible = this.width() * this.fpp;
    this.left = Math.max(0, Math.min(left, this.frames - visible));
    this.queueFetch();
    this.draw();
  }

  /** Zoom by `factor` (below 1 zooms in), keeping the frame at CSS x `anchorX` where it is. */
  zoom(factor: number, anchorX = this.width() / 2): void {
    const anchor = this.left + anchorX * this.fpp;
    const fpp = Math.min(this.maxFpp(), Math.max(this.minFpp(), this.fpp * factor));
    this.setView(anchor - anchorX * fpp, fpp);
  }

  /** Zoom keeping the playhead in place when it is visible, the centre otherwise. */
  zoomAroundPlayhead(factor: number): void {
    const x = this.frameToX(this.playhead);
    this.zoom(factor, x >= 0 && x <= this.width() ? x : undefined);
  }

  /** Multiply the vertical magnification (1 to 256). Returns the new value. */
  scaleGain(factor: number): number {
    this.gain = Math.min(256, Math.max(1, this.gain * factor));
    this.draw();
    return this.gain;
  }

  fitAll(): void {
    this.setView(0, this.maxFpp());
  }

  fitRange(start: number, end: number): void {
    const span = Math.max(end - start, 16);
    const fpp = (span * 1.1) / this.width();
    this.setView(start - span * 0.05, fpp);
  }

  /** Centre the view on a frame at a zoom where one millisecond is `pxPerMs` pixels wide. */
  zoomToFrame(frame: number, pxPerMs = 8): void {
    const fpp = this.rate / 1000 / pxPerMs;
    this.setView(frame - (this.width() / 2) * fpp, fpp);
  }

  private frameToX(frame: number): number {
    return (frame - this.left) / this.fpp;
  }

  /** The frame under a CSS x position: the frame whose span contains it. */
  private xToFrame(x: number): number {
    return Math.max(0, Math.min(this.frames, Math.floor(this.left + x * this.fpp)));
  }

  /** The frame boundary nearest a CSS x position, for placing an edge between two frames. */
  private xToBoundary(x: number): number {
    return Math.max(0, Math.min(this.frames, Math.round(this.left + x * this.fpp)));
  }

  /** The boundary for a dragged edge: the frame of a beat when one is near and snapping is on, the boundary under the pointer otherwise. */
  private dragBoundary(x: number, free: boolean): number {
    const f = this.xToBoundary(x);
    if (!this.grid || !this.snapToBeats || free) return f;
    const beat = beatFrame(this.grid, this.rate, nearestBeat(this.grid, this.rate, f));
    return beat >= 0 && beat <= this.frames && Math.abs(this.frameToX(beat) - x) <= BEAT_SNAP_PX ? beat : f;
  }

  /** Lines at the beats, heavier at the first beat of each bar, with bar numbers when there is room. */
  private drawBeats(ctx: CanvasRenderingContext2D, w: number, h: number): void {
    const g = this.grid;
    if (!g) return;
    const beatPx = beatPeriod(g.bpm, this.rate) / this.fpp;
    const barsOnly = beatPx < MIN_BEAT_PX;
    if (barsOnly && beatPx * g.beatsPerBar < MIN_BEAT_PX) return;
    const c = this.colors;
    const last = this.left + w * this.fpp;
    ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.textBaseline = 'top';
    for (let k = firstBeatFrom(g, this.rate, Math.max(0, Math.floor(this.left))); ; k++) {
      const frame = beatFrame(g, this.rate, k);
      if (frame > last || frame > this.frames) break;
      const bar = startsBar(g, k);
      if (barsOnly && !bar) continue;
      const x = Math.round(this.frameToX(frame));
      ctx.fillStyle = bar ? c.ruler : c.mid;
      ctx.fillRect(x, RULER + 1, 1, h - RULER - 1);
      if (bar && beatPx * g.beatsPerBar >= 34) ctx.fillText(String(Math.floor(k / g.beatsPerBar) + 1), x + 3, RULER + 3);
    }
  }

  private resized(): void {
    if (this.frames === 0) return;
    this.setView(this.left, this.fpp);
    void this.loadOverview();
  }

  private queueFetch(): void {
    if (this.fetchQueued) return;
    this.fetchQueued = true;
    requestAnimationFrame(() => {
      this.fetchQueued = false;
      void this.loadDetail();
    });
  }

  private async loadDetail(): Promise<void> {
    if (this.frames === 0) return;
    const cols = Math.round(this.width() * devicePixelRatio);
    const start = Math.max(0, Math.floor(this.left));
    const end = Math.min(this.frames, Math.ceil(this.left + this.width() * this.fpp) + 1);
    if (end <= start) return;
    const buckets = Math.min(cols, end - start);
    const have = this.detailPeaks;
    if (have && have.start === start && have.end === end && have.buckets === buckets) return;
    this.detailAbort?.abort();
    const abort = (this.detailAbort = new AbortController());
    try {
      const data = await this.o.peaks(start, end, buckets, abort.signal);
      if (abort.signal.aborted) return;
      this.detailPeaks = { start, end, buckets, data };
      this.draw();
    } catch {
      // Superseded by a newer view, or the server is gone: the stale picture stays.
    }
  }

  private async loadOverview(): Promise<void> {
    if (this.frames === 0) return;
    const frames = this.frames;
    const buckets = Math.min(Math.round((this.o.overview.clientWidth || 1) * devicePixelRatio), frames);
    try {
      const data = await this.o.peaks(0, frames, buckets, new AbortController().signal);
      if (frames !== this.frames) return;
      this.overviewPeaks = { start: 0, end: frames, buckets, data };
      this.draw();
    } catch {
      // The overview stays empty.
    }
  }

  private draw(): void {
    if (this.drawQueued) return;
    this.drawQueued = true;
    requestAnimationFrame(() => {
      this.drawQueued = false;
      this.drawDetail();
      this.drawOverview();
    });
  }

  private prepare(canvas: HTMLCanvasElement): { ctx: CanvasRenderingContext2D; w: number; h: number } {
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    const dpr = devicePixelRatio;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    return { ctx, w, h };
  }

  private drawDetail(): void {
    const { ctx, w, h } = this.prepare(this.o.detail);
    if (this.frames === 0) return;
    const c = this.colors;
    const top = RULER;
    const mid = top + (h - top) / 2;
    const amp = ((h - top) / 2 - 4) * this.gain;

    // Selection background.
    let sx0 = 0;
    let sx1 = 0;
    if (this.sel) {
      sx0 = this.frameToX(this.sel.start);
      sx1 = this.frameToX(this.sel.end);
      ctx.fillStyle = c.selBg;
      ctx.fillRect(Math.max(0, sx0), top, Math.min(w, sx1) - Math.max(0, sx0), h - top);
    }

    this.drawRuler(ctx, w);

    ctx.strokeStyle = c.mid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, Math.round(mid) + 0.5);
    ctx.lineTo(w, Math.round(mid) + 0.5);
    ctx.stroke();

    this.drawBeats(ctx, w, h);

    const p = this.detailPeaks;
    if (p) {
      // A magnified wave is cut off at the view's edges instead of running over the ruler.
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, top + 1, w, h - top - 1);
      ctx.clip();
      const framesPerBucket = (p.end - p.start) / p.buckets;
      const bucketPx = framesPerBucket / this.fpp;
      const inSel = (frame: number) => this.sel !== null && frame >= this.sel.start && frame < this.sel.end;
      if (framesPerBucket === 1 && bucketPx >= 3) {
        // Single samples: a stem and a dot for each frame, centred on the frame's span.
        for (let i = 0; i < p.buckets; i++) {
          const frame = p.start + i;
          const x = this.frameToX(frame + 0.5);
          if (x < -bucketPx || x > w + bucketPx) continue;
          const lo = p.data[i * 2]!;
          const hi = p.data[i * 2 + 1]!;
          ctx.fillStyle = ctx.strokeStyle = inSel(frame) ? c.waveSel : c.wave;
          ctx.beginPath();
          ctx.moveTo(x, mid - hi * amp);
          ctx.lineTo(x, mid - lo * amp);
          ctx.moveTo(x, mid);
          ctx.lineTo(x, mid - (Math.abs(hi) > Math.abs(lo) ? hi : lo) * amp);
          ctx.stroke();
          const r = Math.min(3, bucketPx / 3);
          for (const v of lo === hi ? [lo] : [lo, hi]) {
            ctx.beginPath();
            ctx.arc(x, mid - v * amp, r, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      } else {
        for (let i = 0; i < p.buckets; i++) {
          const frame = p.start + i * framesPerBucket;
          const x = this.frameToX(frame);
          if (x + bucketPx < 0 || x > w) continue;
          const lo = p.data[i * 2]!;
          const hi = p.data[i * 2 + 1]!;
          const y0 = mid - hi * amp;
          const y1 = mid - lo * amp;
          ctx.fillStyle = inSel(frame + framesPerBucket / 2) ? c.waveSel : c.wave;
          ctx.fillRect(x, y0, Math.max(bucketPx, 1 / devicePixelRatio), Math.max(y1 - y0, 1));
        }
      }
      ctx.restore();
    }

    // Selection edges with grab handles.
    if (this.sel) {
      ctx.fillStyle = c.edge;
      for (const [x, dir] of [[sx0, 1], [sx1, -1]] as const) {
        if (x < -10 || x > w + 10) continue;
        ctx.fillRect(Math.round(x) - (dir === 1 ? 0 : 1), top, 1, h - top);
        ctx.beginPath();
        ctx.moveTo(x, top);
        ctx.lineTo(x + dir * 9, top);
        ctx.lineTo(x, top + 11);
        ctx.closePath();
        ctx.fill();
      }
    }

    const px = this.frameToX(this.playhead);
    if (px >= 0 && px <= w) {
      ctx.fillStyle = c.playhead;
      ctx.fillRect(Math.round(px), 0, 1, h);
      ctx.beginPath();
      ctx.moveTo(px - 5, 0);
      ctx.lineTo(px + 6, 0);
      ctx.lineTo(px + 0.5, 7);
      ctx.closePath();
      ctx.fill();
    }
  }

  private drawRuler(ctx: CanvasRenderingContext2D, w: number): void {
    const c = this.colors;
    const secondsPerPx = this.fpp / this.rate;
    const step = TICK_STEPS.find((s) => s / secondsPerPx >= 92) ?? 3600;
    const decimals = step < 0.001 ? 6 : step < 1 ? 3 : 0;
    ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = c.ruler;
    ctx.strokeStyle = c.line;
    ctx.lineWidth = 1;
    const first = Math.floor(this.left / this.rate / step);
    const last = Math.ceil((this.left + w * this.fpp) / this.rate / step);
    ctx.beginPath();
    for (let i = first; i <= last; i++) {
      // i * step is computed in whole steps to avoid accumulating error across the ruler.
      const frame = Math.round(i * step * this.rate * 1e6) / 1e6;
      const x = Math.round(this.frameToX(frame)) + 0.5;
      if (x < -60 || x > w) continue;
      ctx.moveTo(x, RULER - 7);
      ctx.lineTo(x, RULER);
      ctx.fillText(formatTime(frame, this.rate, decimals), x + 4, RULER / 2 - 1);
    }
    ctx.moveTo(0, RULER + 0.5);
    ctx.lineTo(w, RULER + 0.5);
    ctx.stroke();
  }

  private drawOverview(): void {
    const { ctx, w, h } = this.prepare(this.o.overview);
    if (this.frames === 0) return;
    const c = this.colors;
    const fx = (frame: number) => (frame / this.frames) * w;
    if (this.sel) {
      ctx.fillStyle = c.selBg;
      ctx.fillRect(fx(this.sel.start), 0, Math.max(1, fx(this.sel.end) - fx(this.sel.start)), h);
    }
    const p = this.overviewPeaks;
    if (p) {
      const bw = w / p.buckets;
      const mid = h / 2;
      const amp = h / 2 - 2;
      const perBucket = this.frames / p.buckets;
      for (let i = 0; i < p.buckets; i++) {
        const frame = (i + 0.5) * perBucket;
        ctx.fillStyle = this.sel && frame >= this.sel.start && frame < this.sel.end ? c.waveSel : c.wave;
        const y0 = mid - p.data[i * 2 + 1]! * amp;
        const y1 = mid - p.data[i * 2]! * amp;
        ctx.fillRect(i * bw, y0, Math.max(bw, 1 / devicePixelRatio), Math.max(y1 - y0, 1));
      }
    }
    // The part of the source the detail view shows.
    const x0 = fx(this.left);
    const x1 = fx(Math.min(this.frames, this.left + this.width() * this.fpp));
    ctx.strokeStyle = c.window;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(Math.max(0.75, x0), 0.75, Math.max(3, Math.min(w - 0.75, x1) - Math.max(0.75, x0)), h - 1.5);
    ctx.fillStyle = c.playhead;
    ctx.fillRect(Math.round(fx(this.playhead)), 0, 1, h);
  }

  private bindDetail(): void {
    const el = this.o.detail;
    type Drag = { kind: 'new'; anchor: number; x0: number; moved: boolean } | { kind: 'start' | 'end' };
    let drag: Drag | null = null;
    const localX = (ev: PointerEvent | WheelEvent) => ev.clientX - el.getBoundingClientRect().left;
    const edgeAt = (x: number): 'start' | 'end' | null => {
      if (!this.sel) return null;
      const ds = Math.abs(x - this.frameToX(this.sel.start));
      const de = Math.abs(x - this.frameToX(this.sel.end));
      if (Math.min(ds, de) > EDGE_GRAB) return null;
      return ds <= de ? 'start' : 'end';
    };
    const moveEdge = (edge: 'start' | 'end', x: number, free: boolean) => {
      if (!this.sel) return;
      const f = this.dragBoundary(x, free);
      if (edge === 'start') this.o.onSelect({ start: Math.min(f, this.sel.end - 1), end: this.sel.end });
      else this.o.onSelect({ start: this.sel.start, end: Math.max(f, this.sel.start + 1) });
    };

    el.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || this.frames === 0) return;
      const x = localX(ev);
      el.setPointerCapture(ev.pointerId);
      if (ev.shiftKey && this.sel) {
        // Shift-click moves the nearer edge here.
        const f = this.xToBoundary(x);
        const edge = Math.abs(f - this.sel.start) <= Math.abs(f - this.sel.end) ? 'start' : 'end';
        drag = { kind: edge };
        moveEdge(edge, x, ev.altKey);
        return;
      }
      const edge = edgeAt(x);
      drag = edge ? { kind: edge } : { kind: 'new', anchor: this.dragBoundary(x, ev.altKey), x0: x, moved: false };
    });
    el.addEventListener('pointermove', (ev) => {
      const x = localX(ev);
      if (!drag) {
        el.style.cursor = edgeAt(x) ? 'ew-resize' : 'crosshair';
        this.o.onHover(this.frames ? Math.min(this.frames - 1, this.xToFrame(x)) : null);
        return;
      }
      if (drag.kind === 'new') {
        if (!drag.moved && Math.abs(x - drag.x0) < 3) return;
        drag.moved = true;
        const f = this.dragBoundary(x, ev.altKey);
        const start = Math.min(drag.anchor, f);
        const end = Math.max(drag.anchor, f);
        if (end > start) this.o.onSelect({ start, end });
      } else moveEdge(drag.kind, x, ev.altKey);
    });
    const finish = (ev: PointerEvent) => {
      if (!drag) return;
      if (drag.kind === 'new' && !drag.moved) this.o.onSeek(Math.min(this.frames - 1, this.xToFrame(localX(ev))));
      drag = null;
    };
    el.addEventListener('pointerup', finish);
    el.addEventListener('pointercancel', () => (drag = null));
    el.addEventListener('pointerleave', () => this.o.onHover(null));
    el.addEventListener(
      'wheel',
      (ev) => {
        if (this.frames === 0) return;
        const unit = ev.deltaMode === 1 ? 16 : 1;
        if (ev.ctrlKey || ev.metaKey) {
          // Pinch on a trackpad arrives as ctrl+wheel.
          ev.preventDefault();
          this.zoom(Math.exp(ev.deltaY * unit * 0.01), localX(ev));
        } else if (ev.shiftKey || Math.abs(ev.deltaX) > Math.abs(ev.deltaY)) {
          ev.preventDefault();
          const d = (Math.abs(ev.deltaX) > Math.abs(ev.deltaY) ? ev.deltaX : ev.deltaY) * unit;
          this.setView(this.left + d * this.fpp, this.fpp);
        }
      },
      { passive: false },
    );
  }

  private bindOverview(): void {
    const el = this.o.overview;
    let dragging = false;
    const go = (ev: PointerEvent) => {
      const x = ev.clientX - el.getBoundingClientRect().left;
      const frame = (x / (el.clientWidth || 1)) * this.frames;
      this.setView(frame - (this.width() * this.fpp) / 2, this.fpp);
    };
    el.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || this.frames === 0) return;
      dragging = true;
      el.setPointerCapture(ev.pointerId);
      go(ev);
    });
    el.addEventListener('pointermove', (ev) => {
      if (dragging) go(ev);
    });
    el.addEventListener('pointerup', () => (dragging = false));
    el.addEventListener('pointercancel', () => (dragging = false));
  }
}
