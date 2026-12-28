/**
 * Sources: fetching, decoding and keeping them.
 *
 * A source directory holds `pcm.f32` (the decoded samples), `peaks.f32` (the
 * drawing index), `meta.json` (written last, so a directory without it is an
 * unfinished load and is removed at start-up) and `exports/`.
 */
import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { checkGrid } from '../shared/beats.ts';
import { cleanName, MAX_NAME_LENGTH, MAX_SAVED_RANGES, type CookieBrowser, type MediaFacts, type SavedRange, type SourceInfo } from '../shared/protocol.ts';
import { writePeaks } from './pcm.ts';
import { lastLine, run } from './run.ts';
import type { Tools } from './tools.ts';

export interface Limits {
  /** Longest source that is decoded, in seconds. */
  maxSourceSeconds: number;
  /** Largest upload or download, in bytes. */
  maxMediaBytes: number;
}

interface Entry {
  info: SourceInfo;
  dir: string;
  abort: AbortController;
  /** Opened once, on first use. A promise, so that two requests arriving together share one pair of files. */
  handles: Promise<{ pcm: FileHandle; peaks: FileHandle }> | null;
}

/** An error whose message is meant for the user. */
export class UserError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/**
 * A playlist or manifest is a list of other files and addresses to open, not
 * audio. ffmpeg has its own guards for these (9.1 refused an ffconcat file with
 * an absolute path as "unsafe file name", and an HLS playlist whose segment was
 * a .wav), but those guards differ between versions and between playlist kinds.
 * Needledrop does not depend on them: a playlist is refused, with a reason,
 * before ffprobe or ffmpeg opens it.
 */
export function isPlaylist(head: Buffer): boolean {
  const text = head.toString('latin1').replace(/^\uFEFF|^\xEF\xBB\xBF/, '').trimStart();
  return /^#EXTM3U/i.test(text) || /^ffconcat version/i.test(text) || /^\[playlist\]/i.test(text) || /<MPD[\s>]/.test(text) || /<smil[\s>]/i.test(text) || /<asx[\s>]/i.test(text) || /^v=0\r?\n/.test(text);
}

const LOSSLESS = /^(flac|alac|wavpack|ape|tta|mlp|truehd|tak|wmalossless|pcm_[suf]\d+(le|be)?(_planar)?|pcm_[su]8)$/;

interface Probe {
  streams?: {
    codec_type?: string;
    codec_name?: string;
    sample_rate?: string;
    channels?: number;
    channel_layout?: string;
    bits_per_raw_sample?: string;
    bits_per_sample?: number;
    start_time?: string;
    duration?: string;
    bit_rate?: string;
  }[];
  format?: { format_name?: string; duration?: string; tags?: Record<string, string> };
}

async function closeHandles(e: Entry): Promise<void> {
  const handles = await e.handles?.catch(() => null);
  e.handles = null;
  await handles?.pcm.close();
  await handles?.peaks.close();
}

export class Store {
  readonly dataDir: string;
  readonly tools: Tools;
  readonly limits: Limits;
  private readonly entries = new Map<string, Entry>();

  constructor(dataDir: string, tools: Tools, limits: Limits) {
    this.dataDir = dataDir;
    this.tools = tools;
    this.limits = limits;
  }

  private get root(): string {
    return path.join(this.dataDir, 'sources');
  }

  /** Read finished sources from disk and remove unfinished ones. */
  async load(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    for (const name of await readdir(this.root)) {
      const dir = path.join(this.root, name);
      try {
        const info = JSON.parse(await readFile(path.join(dir, 'meta.json'), 'utf8')) as SourceInfo;
        if (info.id !== name || info.state !== 'ready' || !/^[a-f0-9]{16}$/.test(name)) throw new Error('not a finished source');
        // Sources loaded before beat grids existed have none.
        info.grid ??= null;
        info.ranges ??= [];
        this.entries.set(name, { info, dir, abort: new AbortController(), handles: null });
      } catch {
        await rm(dir, { recursive: true, force: true });
      }
    }
  }

  list(): SourceInfo[] {
    return [...this.entries.values()].map((e) => e.info).sort((a, b) => b.createdAt - a.createdAt);
  }

  get(id: string): SourceInfo | null {
    return this.entries.get(id)?.info ?? null;
  }

  dirOf(id: string): string {
    const e = this.entries.get(id);
    if (!e) throw new UserError('No such source.', 404);
    return e.dir;
  }

  /** A ready source and its open files. */
  async ready(id: string): Promise<{ info: SourceInfo; media: MediaFacts; dir: string; pcm: FileHandle; peaks: FileHandle }> {
    const e = this.entries.get(id);
    if (!e) throw new UserError('No such source.', 404);
    if (e.info.state !== 'ready' || !e.info.media) throw new UserError('This source is not ready yet.', 409);
    e.handles ??= (async () => {
      const pcm = await open(path.join(e.dir, 'pcm.f32'), 'r');
      try {
        return { pcm, peaks: await open(path.join(e.dir, 'peaks.f32'), 'r') };
      } catch (err) {
        await pcm.close();
        throw err;
      }
    })();
    let handles;
    try {
      handles = await e.handles;
    } catch (err) {
      e.handles = null;
      throw err;
    }
    return { info: e.info, media: e.info.media, dir: e.dir, ...handles };
  }

  /** Keep a beat grid with a ready source, or remove it with null. */
  async setGrid(id: string, body: unknown): Promise<SourceInfo> {
    const e = this.entries.get(id);
    if (!e) throw new UserError('No such source.', 404);
    if (e.info.state !== 'ready') throw new UserError('This source is not ready yet.', 409);
    let grid;
    try {
      grid = checkGrid(body, e.info.frames);
    } catch (err) {
      throw new UserError((err as Error).message);
    }
    return this.keep(e, { ...e.info, grid });
  }

  /** Replace the saved ranges of a ready source with the list given. */
  async setRanges(id: string, body: unknown): Promise<SourceInfo> {
    const e = this.entries.get(id);
    if (!e) throw new UserError('No such source.', 404);
    if (e.info.state !== 'ready') throw new UserError('This source is not ready yet.', 409);
    if (!Array.isArray(body)) throw new UserError('The saved ranges must be a list.');
    if (body.length > MAX_SAVED_RANGES) throw new UserError(`A source keeps at most ${MAX_SAVED_RANGES} saved ranges.`);
    const ranges: SavedRange[] = [];
    const ids = new Set<string>();
    for (const raw of body as unknown[]) {
      const r = (raw ?? {}) as Record<string, unknown>;
      const rid = r['id'];
      if (typeof rid !== 'string' || !/^[a-z0-9]{1,24}$/.test(rid) || ids.has(rid)) throw new UserError('Each saved range needs its own short id.');
      ids.add(rid);
      const name = cleanName(r['name']);
      if (name === null) throw new UserError(`A saved range needs a name of 1 to ${MAX_NAME_LENGTH} characters.`);
      const start = r['start'];
      const end = r['end'];
      if (typeof start !== 'number' || typeof end !== 'number' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !(start >= 0 && start < end && end <= e.info.frames)) {
        throw new UserError(`“${name}” must satisfy 0 <= start < end <= ${e.info.frames} (in frames).`);
      }
      ranges.push({ id: rid, name, start, end });
    }
    return this.keep(e, { ...e.info, ranges });
  }

  /** Write a ready source's facts (by rename, so a crash leaves the old ones) and use them from now on. */
  private async keep(e: Entry, info: SourceInfo): Promise<SourceInfo> {
    const tmp = path.join(e.dir, `meta.json.${randomBytes(4).toString('hex')}`);
    await writeFile(tmp, JSON.stringify(info, null, 2));
    await rename(tmp, path.join(e.dir, 'meta.json'));
    e.info = info;
    return info;
  }

  async remove(id: string): Promise<void> {
    const e = this.entries.get(id);
    if (!e) throw new UserError('No such source.', 404);
    e.abort.abort();
    this.entries.delete(id);
    await closeHandles(e);
    await rm(e.dir, { recursive: true, force: true });
  }

  async close(): Promise<void> {
    for (const e of this.entries.values()) {
      e.abort.abort();
      await closeHandles(e);
    }
  }

  private async create(origin: SourceInfo['origin'], title: string): Promise<Entry> {
    const id = randomBytes(8).toString('hex');
    const dir = path.join(this.root, id);
    await mkdir(path.join(dir, 'exports'), { recursive: true });
    const info: SourceInfo = {
      id,
      createdAt: Date.now(),
      origin,
      state: 'fetching',
      progress: null,
      error: null,
      title,
      uploader: null,
      webpageUrl: null,
      media: null,
      frames: 0,
      diskBytes: 0,
      grid: null,
      ranges: [],
    };
    const entry: Entry = { info, dir, abort: new AbortController(), handles: null };
    this.entries.set(id, entry);
    return entry;
  }

  /** Load a link. Returns at once; the work continues and is reported through the source's state. */
  async addUrl(rawUrl: string, cookies: CookieBrowser | null): Promise<SourceInfo> {
    let url: URL;
    try {
      url = new URL(rawUrl.trim());
    } catch {
      throw new UserError('That is not a link. It should start with https://');
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new UserError('Only http and https links can be loaded.');
    if (!this.tools.ytdlp) throw new UserError('yt-dlp is not installed, so links cannot be loaded. Install it with: brew install yt-dlp', 501);
    const entry = await this.create({ kind: 'url', url: url.href }, url.hostname);
    void this.work(entry, async () => this.fetch(entry, url.href, cookies));
    return entry.info;
  }

  /** Store an uploaded file, then decode it. Returns once the bytes are on disk. */
  async addUpload(name: string, body: Readable): Promise<SourceInfo> {
    const clean = path.basename(name).replace(/[\u0000-\u001f]/g, '').slice(0, 200) || 'audio';
    const entry = await this.create({ kind: 'file', name: clean }, clean.replace(/\.[^.]+$/, '') || clean);
    const ext = /\.[A-Za-z0-9]{1,8}$/.exec(clean)?.[0] ?? '';
    const file = path.join(entry.dir, `media${ext.toLowerCase()}`);
    try {
      let bytes = 0;
      const max = this.limits.maxMediaBytes;
      await pipeline(
        body,
        async function* (source: AsyncIterable<Buffer>) {
          for await (const chunk of source) {
            bytes += chunk.length;
            if (bytes > max) throw new UserError('The file is larger than the upload limit.', 413);
            yield chunk;
          }
        },
        createWriteStream(file),
      );
      if (bytes === 0) throw new UserError('The file is empty.');
    } catch (err) {
      await this.remove(entry.info.id);
      throw err;
    }
    void this.work(entry, async () => file);
    return entry.info;
  }

  /**
   * Load a file that is already on this machine (it is moved into the source). Resolves when the
   * source is ready; throws, and leaves no source behind, when it cannot be decoded.
   */
  async addLocal(file: string, origin: SourceInfo['origin'], title: string, uploader: string | null): Promise<SourceInfo> {
    const entry = await this.create(origin, title);
    const media = path.join(entry.dir, `media${path.extname(file).toLowerCase()}`);
    await rename(file, media);
    await this.work(entry, async () => media);
    const info = entry.info;
    if (info.state !== 'ready') {
      const why = info.error ?? 'Loading was cancelled.';
      if (this.entries.has(info.id)) await this.remove(info.id);
      throw new UserError(why);
    }
    if (uploader !== null) return this.keep(entry, { ...info, uploader });
    return info;
  }

  /** Run a load to its end, recording failure in the source instead of throwing. */
  private async work(entry: Entry, obtain: () => Promise<string>): Promise<void> {
    const { info } = entry;
    try {
      const media = await obtain();
      await this.decode(entry, media);
      await rm(media, { force: true });
      info.diskBytes = (await stat(path.join(entry.dir, 'pcm.f32'))).size + (await stat(path.join(entry.dir, 'peaks.f32'))).size;
      info.progress = null;
      info.state = 'ready';
      await writeFile(path.join(entry.dir, 'meta.json'), JSON.stringify(info, null, 2));
    } catch (err) {
      if (entry.abort.signal.aborted) return;
      info.state = 'error';
      info.progress = null;
      info.error = err instanceof UserError ? err.message : `Unexpected failure: ${err instanceof Error ? err.message : String(err)}`;
      // Keep the record so the page can show the reason; drop the files.
      for (const f of await readdir(entry.dir).catch(() => [])) {
        if (f !== 'exports') await rm(path.join(entry.dir, f), { recursive: true, force: true });
      }
    }
  }

  /** Download the best audio of a link with yt-dlp. Returns the downloaded file. */
  private async fetch(entry: Entry, url: string, cookies: CookieBrowser | null): Promise<string> {
    const { info, dir } = entry;
    const args = [
      '--ignore-config',
      '--no-playlist',
      '--playlist-items', '1',
      // Mono or stereo first: a surround mix is rarely what a sample should be, and
      // sites that offer one also offer stereo. Surround is taken when it is all there is.
      '--format', 'bestaudio[audio_channels<=2]/bestaudio/best',
      '--match-filter', `!is_live & duration<=?${this.limits.maxSourceSeconds}`,
      '--max-filesize', String(this.limits.maxMediaBytes),
      '--socket-timeout', '20',
      '--no-mtime',
      '--write-info-json',
      '--no-write-comments',
      '--progress',
      '--newline',
      '--progress-template', 'download:NDP %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s',
      '--ffmpeg-location', path.dirname(this.tools.ffmpeg),
      '--output', path.join(dir, 'media.%(ext)s'),
    ];
    if (cookies) args.push('--cookies-from-browser', cookies);
    // After "--" nothing is read as an option, whatever the link looks like.
    args.push('--', url);

    const errors: string[] = [];
    const onLine = (line: string) => {
      const p = /^NDP (\S+) (\S+) (\S+)/.exec(line.trim());
      if (p) {
        const done = Number(p[1]);
        const total = Number(p[2]) || Number(p[3]);
        info.progress = Number.isFinite(done) && total > 0 ? Math.min(1, done / total) : null;
      } else if (/^ERROR:/.test(line)) {
        errors.push(line.replace(/^ERROR:\s*/, ''));
      }
    };
    const result = await run(this.tools.ytdlp!, args, { signal: entry.abort.signal, onStdoutLine: onLine, onStderrLine: onLine });

    const files = await readdir(dir);
    const infoFile = files.find((f) => f.endsWith('.info.json'));
    if (infoFile) {
      try {
        const meta = JSON.parse(await readFile(path.join(dir, infoFile), 'utf8')) as Record<string, unknown>;
        const str = (k: string) => (typeof meta[k] === 'string' && meta[k] !== '' ? (meta[k] as string) : null);
        info.title = str('title') ?? info.title;
        info.uploader = str('uploader') ?? str('channel') ?? str('artist');
        info.webpageUrl = str('webpage_url');
      } catch {
        // The title stays the host name.
      }
      await rm(path.join(dir, infoFile), { force: true });
    }
    const media = files.find((f) => f.startsWith('media.') && !/\.(json|part|ytdl|tmp)$/.test(f));
    if (result.code !== 0 || !media) {
      const reason = errors.at(-1) ?? lastLine(result.stderr);
      if (reason) throw new UserError(`yt-dlp could not load this link: ${reason}`);
      throw new UserError(
        `Nothing was downloaded. Live streams, and sources longer than ${Math.round(this.limits.maxSourceSeconds / 60)} minutes, are not loaded.`,
      );
    }
    return path.join(dir, media);
  }

  /** Decode a media file to pcm.f32 and build peaks.f32. */
  private async decode(entry: Entry, media: string): Promise<void> {
    const { info, dir } = entry;
    const { signal } = entry.abort;
    info.state = 'probing';
    info.progress = null;

    const fh = await open(media, 'r');
    try {
      const head = Buffer.alloc(1024);
      const { bytesRead } = await fh.read(head, 0, head.length, 0);
      if (isPlaylist(head.subarray(0, bytesRead))) {
        throw new UserError('This is a playlist, not audio: it only lists other files or addresses. Load the audio file itself, or paste the link.');
      }
    } finally {
      await fh.close();
    }

    const probed = await run(this.tools.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', media], { signal, captureStdout: true });
    let probe: Probe = {};
    try {
      probe = JSON.parse(probed.stdout) as Probe;
    } catch {
      // handled below
    }
    const stream = probe.streams?.find((s) => s.codec_type === 'audio');
    if (probed.code !== 0 || !stream) {
      throw new UserError(probe.streams?.length ? 'This file has no audio track.' : 'This is not a media file ffmpeg can read.');
    }
    const sampleRate = Number(stream.sample_rate);
    const channels = stream.channels ?? 0;
    if (!(sampleRate > 0) || !(channels > 0)) throw new UserError('The audio track does not declare a sample rate and channel count.');
    const codec = stream.codec_name ?? 'unknown';
    const lossless = LOSSLESS.test(codec);
    const bits = Number(stream.bits_per_raw_sample) || stream.bits_per_sample || 0;
    const startSeconds = Number(stream.start_time);
    info.media = {
      codec,
      container: probe.format?.format_name ?? 'unknown',
      sampleRate,
      channels,
      channelLayout: stream.channel_layout ?? null,
      bitsPerSample: lossless && bits > 0 ? bits : null,
      lossless,
      bitRate: Number(stream.bit_rate) || null,
      startTimeUs: Number.isFinite(startSeconds) ? Math.round(startSeconds * 1e6) : 0,
    };
    if (info.origin.kind === 'file') {
      const tags = Object.fromEntries(Object.entries(probe.format?.tags ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
      if (tags['title']) info.title = tags['title'];
      info.uploader = tags['artist'] ?? null;
    }
    const duration = Number(stream.duration) || Number(probe.format?.duration) || 0;
    if (duration > this.limits.maxSourceSeconds) {
      throw new UserError(`This source is ${Math.round(duration / 60)} minutes long; the limit is ${Math.round(this.limits.maxSourceSeconds / 60)} minutes.`);
    }

    info.state = 'decoding';
    info.progress = 0;
    const pcmPath = path.join(dir, 'pcm.f32');
    const decoded = await run(
      this.tools.ffmpeg,
      [
        '-nostdin', '-hide_banner', '-v', 'error', '-nostats', '-progress', 'pipe:1',
        '-i', media,
        '-map', '0:a:0', '-vn', '-sn', '-dn',
        // Keep the file's timeline, as a player shows it: an audio track that starts
        // after the file does (behind its video, say) is padded with silence, and
        // one that starts before it is trimmed, so frame 0 is the file's time 0.
        // No samples are stretched or resampled (measured: a FLAC decodes to the
        // same bytes with and without this filter).
        '-af', 'aresample=async=1:first_pts=0',
        '-ar', String(sampleRate), '-ac', String(channels),
        '-c:a', 'pcm_f32le', '-f', 'f32le',
        '-t', String(this.limits.maxSourceSeconds),
        '-y', pcmPath,
      ],
      {
        signal,
        onStdoutLine: (line) => {
          const m = /^out_time_us=(\d+)/.exec(line);
          if (m && duration > 0) info.progress = Math.min(1, Number(m[1]) / 1e6 / duration);
        },
      },
    );
    const size = await stat(pcmPath).then((s) => s.size, () => 0);
    const frames = Math.floor(size / (4 * channels));
    if (frames === 0) throw new UserError(`ffmpeg could not decode the audio: ${lastLine(decoded.stderr) || 'no samples were produced'}`);
    if (decoded.code !== 0) throw new UserError(`ffmpeg stopped while decoding: ${lastLine(decoded.stderr)}`);
    info.frames = frames;

    info.state = 'indexing';
    info.progress = 0;
    await writePeaks(pcmPath, path.join(dir, 'peaks.f32'), channels, frames, (p) => {
      info.progress = p;
    });
    signal.throwIfAborted();
  }
}
