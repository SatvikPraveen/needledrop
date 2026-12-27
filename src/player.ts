/**
 * Playback.
 *
 * Two paths, for two jobs:
 *   - `track`: an <audio> element on the server's WAV view of the source. Good
 *     for finding a place in a long song; it can start anywhere at once.
 *   - `clip`: the selection's own samples in a Web Audio buffer. It starts on
 *     the first selected sample and stops after the last one, so what is heard
 *     is what will be exported; a loop repeats without a gap.
 */
import { api, HOSTED } from './api.ts';

export type PlayMode = 'idle' | 'track' | 'clip';

interface Clip {
  key: string;
  buffer: AudioBuffer;
}

export class Player {
  private readonly audio = new Audio();
  private ctx: AudioContext | null = null;
  private node: AudioBufferSourceNode | null = null;
  private clip: Clip | null = null;
  private clipFetch: AbortController | null = null;
  private sourceId: string | null = null;
  private rate = 1;
  private channels = 1;
  private mode: PlayMode = 'idle';
  /** For clip mode: first frame of the buffer, the frame playback started at, its length, start time, looping. */
  private clipState = { base: 0, from: 0, length: 0, t0: 0, loop: false };
  onChange: (mode: PlayMode) => void = () => {};

  constructor() {
    this.audio.preload = 'auto';
    // From the hosted page the audio is another origin's: ask for it with CORS, which the server grants to that page only.
    if (HOSTED) this.audio.crossOrigin = 'anonymous';
    this.audio.addEventListener('ended', () => this.setMode('idle'));
    this.audio.addEventListener('pause', () => {
      if (this.mode === 'track') this.setMode('idle');
    });
  }

  setSource(id: string | null, sampleRate = 1, channels = 1): void {
    this.stop();
    this.clip = null;
    this.sourceId = id;
    this.rate = sampleRate;
    this.channels = channels;
    if (id) this.audio.src = api.audioUrl(id);
    else this.audio.removeAttribute('src');
    void this.ctx?.close();
    this.ctx = null;
  }

  get playing(): PlayMode {
    return this.mode;
  }

  private setMode(mode: PlayMode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    this.onChange(mode);
  }

  stop(): void {
    this.clipFetch?.abort();
    this.clipFetch = null;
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
    if (!this.audio.paused) this.audio.pause();
    this.setMode('idle');
  }

  async playTrack(fromFrame: number): Promise<void> {
    if (!this.sourceId) return;
    this.stop();
    this.audio.currentTime = fromFrame / this.rate;
    this.setMode('track');
    try {
      await this.audio.play();
    } catch {
      this.setMode('idle');
    }
  }

  /**
   * Play frames [start, end) exactly. `from` and `count` play only a part of
   * the range (for hearing the first or last second); a loop always repeats the whole range.
   */
  async playClip(start: number, end: number, opts: { loop?: boolean; from?: number; count?: number } = {}): Promise<void> {
    const id = this.sourceId;
    if (!id) return;
    this.stop();
    const key = `${id}:${start}:${end}`;
    if (this.clip?.key !== key) {
      const abort = (this.clipFetch = new AbortController());
      const data = await api.pcm(id, start, end, abort.signal);
      if (abort.signal.aborted) return;
      this.ctx ??= this.makeContext();
      const frames = end - start;
      const buffer = this.ctx.createBuffer(this.channels, frames, this.rate);
      for (let c = 0; c < this.channels; c++) {
        const ch = buffer.getChannelData(c);
        for (let i = 0; i < frames; i++) ch[i] = data[i * this.channels + c]!;
      }
      this.clip = { key, buffer };
    }
    const ctx = (this.ctx ??= this.makeContext());
    if (ctx.state === 'suspended') await ctx.resume();
    const node = ctx.createBufferSource();
    node.buffer = this.clip.buffer;
    node.connect(ctx.destination);
    const from = opts.from ?? start;
    const loop = opts.loop === true && opts.count === undefined;
    node.loop = loop;
    const t0 = ctx.currentTime + 0.03;
    if (opts.count !== undefined) node.start(t0, (from - start) / this.rate, opts.count / this.rate);
    else node.start(t0, (from - start) / this.rate);
    node.onended = () => {
      if (this.node === node) {
        this.node = null;
        this.setMode('idle');
      }
    };
    this.node = node;
    this.clipState = { base: start, from, length: end - start, t0, loop };
    this.setMode('clip');
  }

  /** An AudioContext at the source's own rate when the browser allows it, so playback is not resampled. */
  private makeContext(): AudioContext {
    try {
      return new AudioContext({ sampleRate: this.rate });
    } catch {
      return new AudioContext();
    }
  }

  /** The frame being heard now, or null when nothing plays. */
  position(): number | null {
    if (this.mode === 'track') return Math.round(this.audio.currentTime * this.rate);
    if (this.mode === 'clip' && this.ctx) {
      const s = this.clipState;
      const played = Math.max(0, Math.round((this.ctx.currentTime - s.t0) * this.rate));
      const offset = s.from - s.base + played;
      return s.base + (s.loop ? offset % s.length : Math.min(offset, s.length));
    }
    return null;
  }
}
