/**
 * Playing a mix.
 *
 * The page does not mix anything itself: it asks the server for the rendered
 * mix and plays those samples, so what is heard is what an export will hold.
 */
import type { MixDoc, MixRender } from '../shared/mix.ts';
import { api } from './api.ts';

export class MixPlayer {
  private ctx: AudioContext | null = null;
  private node: AudioBufferSourceNode | null = null;
  private fetching: AbortController | null = null;
  private held: { key: string; buffer: AudioBuffer; render: MixRender } | null = null;
  private state = { from: 0, t0: 0, rate: 1, frames: 0 };
  private active = false;
  onChange: (playing: boolean) => void = () => {};

  get playing(): boolean {
    return this.active;
  }

  private set(active: boolean): void {
    if (this.active === active) return;
    this.active = active;
    this.onChange(active);
  }

  stop(): void {
    this.fetching?.abort();
    this.fetching = null;
    if (this.node) {
      this.node.onended = null;
      try {
        this.node.stop();
      } catch {
        // not started
      }
      this.node.disconnect();
      this.node = null;
    }
    this.set(false);
  }

  /** Render `doc` (unless this very mix is still held) and play it from frame `from`. Returns what the render measured. */
  async play(doc: MixDoc, from: number): Promise<MixRender | null> {
    this.stop();
    const key = JSON.stringify(doc);
    if (this.held?.key !== key) {
      const abort = (this.fetching = new AbortController());
      const { data, render } = await api.previewMix(doc, abort.signal);
      if (abort.signal.aborted) return null;
      this.fetching = null;
      if (this.ctx?.sampleRate !== render.sampleRate) {
        void this.ctx?.close();
        this.ctx = this.makeContext(render.sampleRate);
      }
      const buffer = this.ctx.createBuffer(render.channels, render.frames, render.sampleRate);
      for (let c = 0; c < render.channels; c++) {
        const ch = buffer.getChannelData(c);
        for (let i = 0; i < render.frames; i++) ch[i] = data[i * render.channels + c]!;
      }
      this.held = { key, buffer, render };
    }
    const { buffer, render } = this.held;
    const ctx = this.ctx!;
    if (ctx.state === 'suspended') await ctx.resume();
    const start = from >= render.frames ? 0 : Math.max(0, from);
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.connect(ctx.destination);
    const t0 = ctx.currentTime + 0.03;
    node.start(t0, start / render.sampleRate);
    node.onended = () => {
      if (this.node === node) {
        this.node = null;
        this.set(false);
      }
    };
    this.node = node;
    this.state = { from: start, t0, rate: render.sampleRate, frames: render.frames };
    this.set(true);
    return render;
  }

  /** A context at the mix's own rate when the browser allows it, so playback is not resampled. */
  private makeContext(rate: number): AudioContext {
    try {
      return new AudioContext({ sampleRate: rate });
    } catch {
      return new AudioContext();
    }
  }

  /** The frame of the mix being heard now, or null when nothing plays. */
  position(): number | null {
    if (!this.active || !this.ctx) return null;
    const s = this.state;
    return Math.min(s.frames, s.from + Math.max(0, Math.round((this.ctx.currentTime - s.t0) * s.rate)));
  }
}
