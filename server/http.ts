/**
 * The local HTTP server: the API under /api and the built page.
 *
 * It listens on 127.0.0.1 only. Two checks keep other web sites out, since
 * any page open in the browser can send requests to a local port:
 *   - the Host header must name this server (blocks DNS rebinding);
 *   - a request that changes anything must carry this server's own Origin
 *     (blocks cross-site form posts and fetches).
 * CORS is granted only to the origins listed in `extraOrigins` (the hosted copy
 * of the page), by exact match; any other origin cannot read responses.
 */
import { createReadStream } from 'node:fs';
import { readFile, rm, stat } from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { COOKIE_BROWSERS, FORMATS, MAX_PREVIEW_SECONDS, type CookieBrowser, type ExportResult, type Health, type TempoResult } from '../shared/protocol.ts';
import { exportSample } from './export.ts';
import { Mixes, mixFrames, validateMix } from './mix.ts';
import { peaksFor, readFrames, wav16Bytes, WAV16_MAX_SAMPLES, WAV_HEADER_BYTES } from './pcm.ts';
import { Stems } from './stems.ts';
import { Store, UserError, type Limits } from './store.ts';
import { estimateTempo, MAX_TEMPO_SECONDS } from './tempo.ts';
import type { Tools } from './tools.ts';

export interface AppOptions {
  dataDir: string;
  tools: Tools;
  limits: Limits;
  port: number;
  /** The built page; null serves the API only. */
  distDir: string | null;
  /**
   * Other origins whose pages may use the API: the Vite dev server, and the copy
   * of the page on GitHub Pages. Each is granted CORS by exact match; no other
   * origin ever is.
   */
  extraOrigins?: readonly string[];
  version: string;
}

export interface App {
  url: string;
  store: Store;
  close: () => Promise<void>;
}

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.opus': 'audio/ogg',
};

const MAX_BUCKETS = 8192;
/** Most frames one /pcm request returns: 10 minutes at 192 kHz. */
const MAX_PCM_FRAMES = 600 * 192_000;

function json(res: ServerResponse, status: number, body: unknown): void {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': data.length, 'cache-control': 'no-store' });
  res.end(data);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > 65536) throw new UserError('Request body too large.', 413);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new UserError('The request body is not JSON.');
  }
}

function intParam(q: URLSearchParams, name: string): number {
  const raw = q.get(name) ?? '';
  const v = /^\d{1,15}$/.test(raw) ? Number(raw) : NaN;
  if (Number.isNaN(v)) throw new UserError(`"${name}" must be a whole number.`);
  return v;
}

/** `bytes=a-b` of a resource of `size` bytes: inclusive bounds, or null for an absent or unusable header. */
export function parseRange(header: string | undefined, size: number): { from: number; to: number } | null | 'unsatisfiable' {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  if (m[1] === '') {
    const n = Number(m[2]);
    if (n === 0) return 'unsatisfiable';
    return { from: Math.max(0, size - n), to: size - 1 };
  }
  const from = Number(m[1]);
  const to = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (from >= size || from > to) return 'unsatisfiable';
  return { from, to };
}

/** Send an exported file, whole or the byte range asked for. */
async function sendExport(req: IncomingMessage, res: ServerResponse, file: string, ext: string, filename: string, download: boolean): Promise<void> {
  const size = (await stat(file)).size;
  const range = parseRange(req.headers.range, size);
  if (range === 'unsatisfiable') {
    res.writeHead(416, { 'content-range': `bytes */${size}` });
    res.end();
    return;
  }
  const from = range?.from ?? 0;
  const to = range?.to ?? size - 1;
  const ascii = filename.replace(/[^\x20-\x7e]|["\\]/g, '_');
  res.writeHead(range ? 206 : 200, {
    'content-type': MIME[`.${ext}`] ?? 'application/octet-stream',
    'content-length': to - from + 1,
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    ...(range ? { 'content-range': `bytes ${from}-${to}/${size}` } : {}),
    ...(download ? { 'content-disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}` } : {}),
  });
  await pipeline(createReadStream(file, { start: from, end: to }), res).catch(() => {});
}

export async function startApp(opts: AppOptions): Promise<App> {
  const store = new Store(opts.dataDir, opts.tools, opts.limits);
  await store.load();
  const mixes = new Mixes(opts.dataDir, store, opts.tools);
  await mixes.load();
  const stems = new Stems(opts.dataDir, store, opts.tools);
  await stems.load();
  let hosts = new Set<string>();
  let origins = new Set<string>();
  const granted = new Set(opts.extraOrigins ?? []);

  /** Stops the work of a request whose client went away. */
  const abortOnClose = (res: ServerResponse): AbortSignal => {
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abort.abort();
    });
    return abort.signal;
  };

  const mixApi = async (req: IncomingMessage, res: ServerResponse, parts: string[], q: URLSearchParams): Promise<void> => {
    const method = req.method ?? 'GET';
    if (parts.length === 1) {
      if (method === 'GET') return json(res, 200, mixes.get());
      if (method === 'PUT') return json(res, 200, await mixes.save(await readJson(req)));
    }
    if (parts.length === 2 && parts[1] === 'preview' && method === 'POST') {
      const body = await readJson(req);
      const doc = validateMix(body, store);
      if (mixFrames(doc, store) > MAX_PREVIEW_SECONDS * doc.sampleRate) throw new UserError(`A mix can be played here up to ${MAX_PREVIEW_SECONDS / 60} minutes; export it to hear a longer one.`, 413);
      const { file, render } = await mixes.preview(doc, abortOnClose(res));
      try {
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': render.frames * render.channels * 4,
          'cache-control': 'no-store',
          'x-needledrop-render': JSON.stringify({ ...render, clips: [] }),
        });
        await pipeline(createReadStream(file), res).catch(() => {});
      } finally {
        await rm(file, { force: true });
      }
      return;
    }
    if (parts[1] === 'saved') {
      if (parts.length === 2 && method === 'GET') return json(res, 200, await mixes.listSaved());
      if (parts.length === 2 && method === 'POST') return json(res, 201, await mixes.saveAs(await readJson(req)));
      const sid = parts[2] ?? '';
      if (!/^[a-f0-9]{12}$/.test(sid)) throw new UserError('Not found.', 404);
      if (parts.length === 4 && parts[3] === 'load' && method === 'POST') return json(res, 200, await mixes.loadSaved(sid));
      if (parts.length === 3 && method === 'DELETE') {
        await mixes.deleteSaved(sid);
        return json(res, 200, { ok: true });
      }
      throw new UserError('Not found.', 404);
    }
    if (parts.length === 2 && parts[1] === 'loudness' && method === 'POST') {
      return json(res, 200, await mixes.clipLoudness(await readJson(req), abortOnClose(res)));
    }
    if (parts.length === 2 && parts[1] === 'exports' && method === 'POST') {
      return json(res, 201, await mixes.export(await readJson(req), abortOnClose(res)));
    }
    if (parts.length === 3 && parts[1] === 'exports' && method === 'GET') {
      const eid = parts[2] ?? '';
      if (!/^[a-f0-9]{12}$/.test(eid)) throw new UserError('Not found.', 404);
      const { result, file } = await mixes.exported(eid);
      return sendExport(req, res, file, FORMATS[result.format].ext, result.filename, q.has('download'));
    }
    throw new UserError('Not found.', 404);
  };

  const api = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    const method = req.method ?? 'GET';
    const parts = url.pathname.split('/').filter(Boolean).slice(1);
    const q = url.searchParams;

    if (parts[0] === 'health' && method === 'GET') {
      const health: Health = {
        ok: true,
        version: opts.version,
        ffmpeg: opts.tools.ffmpegVersion,
        ffmpegNote: opts.tools.ffmpegNote,
        ytdlp: opts.tools.ytdlpVersion,
        demucs: opts.tools.demucs !== null,
        maxSourceSeconds: opts.limits.maxSourceSeconds,
        dataDir: opts.dataDir,
      };
      return json(res, 200, health);
    }
    if (parts[0] === 'mix') return mixApi(req, res, parts, q);
    if (parts[0] === 'stems' && parts.length === 1 && method === 'GET') return json(res, 200, { job: stems.current() });
    if (parts[0] === 'stems' && parts.length === 2 && /^[a-f0-9]{12}$/.test(parts[1] ?? '')) {
      if (method === 'GET') return json(res, 200, stems.get(parts[1]!));
      if (method === 'DELETE') {
        await stems.cancel(parts[1]!);
        return json(res, 200, { ok: true });
      }
    }
    if (parts[0] !== 'sources') throw new UserError('Not found.', 404);

    if (parts.length === 1) {
      if (method === 'GET') return json(res, 200, store.list());
      if (method === 'POST') {
        const body = (await readJson(req)) as { url?: unknown; cookiesFromBrowser?: unknown };
        if (typeof body.url !== 'string') throw new UserError('A link is required.');
        const c = body.cookiesFromBrowser;
        if (c != null && !COOKIE_BROWSERS.includes(c as CookieBrowser)) throw new UserError('Unknown browser.');
        return json(res, 202, await store.addUrl(body.url, (c as CookieBrowser | null | undefined) ?? null));
      }
    }
    if (parts.length === 2 && parts[1] === 'upload' && method === 'PUT') {
      return json(res, 202, await store.addUpload(q.get('name') ?? 'audio', req));
    }

    const id = parts[1] ?? '';
    if (!/^[a-f0-9]{16}$/.test(id)) throw new UserError('Not found.', 404);

    if (parts.length === 2) {
      if (method === 'GET') {
        const info = store.get(id);
        if (!info) throw new UserError('No such source.', 404);
        return json(res, 200, info);
      }
      if (method === 'DELETE') {
        await store.remove(id);
        return json(res, 200, { ok: true, removedClips: await mixes.dropSource(id) });
      }
    }

    if (parts.length === 3 && parts[2] === 'peaks' && method === 'GET') {
      const src = await store.ready(id);
      const start = intParam(q, 'start');
      const end = intParam(q, 'end');
      const buckets = intParam(q, 'buckets');
      if (!(start < end) || end > src.info.frames) throw new UserError('Range outside the source.');
      if (buckets < 1 || buckets > MAX_BUCKETS || buckets > end - start) throw new UserError('"buckets" must be between 1 and the number of frames, at most 8192.');
      const peaks = await peaksFor(src.pcm, src.peaks, src.media.channels, start, end, buckets);
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': peaks.byteLength, 'cache-control': 'no-store' });
      res.end(Buffer.from(peaks.buffer));
      return;
    }

    if (parts.length === 3 && parts[2] === 'stems' && method === 'POST') {
      return json(res, 202, await stems.start(id, await readJson(req)));
    }

    if (parts.length === 3 && parts[2] === 'ranges' && method === 'PUT') {
      return json(res, 200, await store.setRanges(id, await readJson(req)));
    }

    if (parts.length === 3 && parts[2] === 'grid' && method === 'PUT') {
      return json(res, 200, await store.setGrid(id, await readJson(req)));
    }

    if (parts.length === 3 && parts[2] === 'tempo' && method === 'POST') {
      const src = await store.ready(id);
      const body = (await readJson(req)) as { start?: unknown; end?: unknown } | null;
      const start = body?.start ?? 0;
      const asked = body?.end ?? src.info.frames;
      if (typeof start !== 'number' || typeof asked !== 'number' || !Number.isSafeInteger(start) || !Number.isSafeInteger(asked) || !(start >= 0 && start < asked && asked <= src.info.frames)) {
        throw new UserError('Range outside the source.');
      }
      // A longer stretch is analysed from its start; the answer says how far it went.
      const end = Math.min(asked, start + MAX_TEMPO_SECONDS * src.media.sampleRate);
      const found = await estimateTempo(src.pcm, src.media.channels, src.media.sampleRate, start, end, abortOnClose(res));
      const result: TempoResult = { estimate: found && { bpm: found.bpm, anchor: found.anchor, confidence: found.confidence }, start, end };
      return json(res, 200, result);
    }

    if (parts.length === 3 && parts[2] === 'pcm' && method === 'GET') {
      const src = await store.ready(id);
      const start = intParam(q, 'start');
      const end = intParam(q, 'end');
      if (!(start < end) || end > src.info.frames) throw new UserError('Range outside the source.');
      if (end - start > MAX_PCM_FRAMES) throw new UserError('Range too long to fetch as samples.', 413);
      const data = await readFrames(src.pcm, src.media.channels, start, end - start);
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': data.byteLength, 'cache-control': 'no-store' });
      res.end(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
      return;
    }

    if (parts.length === 3 && parts[2] === 'audio.wav' && (method === 'GET' || method === 'HEAD')) {
      const src = await store.ready(id);
      const { sampleRate, channels } = src.media;
      if (src.info.frames * channels > WAV16_MAX_SAMPLES) throw new UserError('This source is too long for the WAV preview.', 413);
      const size = WAV_HEADER_BYTES + src.info.frames * channels * 2;
      const range = parseRange(req.headers.range, size);
      if (range === 'unsatisfiable') {
        res.writeHead(416, { 'content-range': `bytes */${size}` });
        res.end();
        return;
      }
      const from = range?.from ?? 0;
      const to = range?.to ?? size - 1;
      res.writeHead(range ? 206 : 200, {
        'content-type': 'audio/wav',
        'content-length': to - from + 1,
        'accept-ranges': 'bytes',
        'cache-control': 'no-store',
        ...(range ? { 'content-range': `bytes ${from}-${to}/${size}` } : {}),
      });
      if (method === 'HEAD') {
        res.end();
        return;
      }
      await pipeline(Readable.from(wav16Bytes(src.pcm, sampleRate, channels, src.info.frames, from, to)), res).catch(() => {
        // The player closed the connection: it does that on every seek.
      });
      return;
    }

    if (parts.length === 3 && parts[2] === 'exports' && method === 'POST') {
      const src = await store.ready(id);
      const result = await exportSample(opts.tools, { media: src.media, dir: src.dir, pcm: src.pcm, frames: src.info.frames }, await readJson(req), abortOnClose(res));
      return json(res, 201, result);
    }

    if (parts.length === 4 && parts[2] === 'exports' && method === 'GET') {
      const eid = parts[3] ?? '';
      if (!/^[a-f0-9]{12}$/.test(eid)) throw new UserError('Not found.', 404);
      const dir = path.join(store.dirOf(id), 'exports');
      let result: ExportResult;
      try {
        result = JSON.parse(await readFile(path.join(dir, `${eid}.json`), 'utf8')) as ExportResult;
      } catch {
        throw new UserError('No such export.', 404);
      }
      const ext = FORMATS[result.format].ext;
      await sendExport(req, res, path.join(dir, `${eid}.${ext}`), ext, result.filename, q.has('download'));
      return;
    }

    throw new UserError('Not found.', 404);
  };

  const page = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new UserError('Method not allowed.', 405);
    if (!opts.distDir) throw new UserError('Not found.', 404);
    let rel: string;
    try {
      rel = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
    } catch {
      throw new UserError('Not found.', 404);
    }
    const file = path.join(opts.distDir, rel);
    if (!file.startsWith(opts.distDir + path.sep)) throw new UserError('Not found.', 404);
    let data: Buffer;
    try {
      data = await readFile(file);
    } catch {
      throw new UserError('Not found.', 404);
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
      'content-length': data.length,
      'cache-control': 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  };

  const server = http.createServer((req, res) => {
    res.setHeader('content-security-policy', CSP);
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('cross-origin-resource-policy', 'same-origin');
    void (async () => {
      try {
        if (!hosts.has(req.headers.host ?? '')) throw new UserError('This server answers only to its own address.', 403);
        const method = req.method ?? 'GET';
        const origin = req.headers.origin ?? '';
        if (granted.has(origin)) {
          res.setHeader('access-control-allow-origin', origin);
          res.setHeader('vary', 'Origin');
          // What the mix preview measured travels in a response header the page must be allowed to read.
          res.setHeader('access-control-expose-headers', 'x-needledrop-render');
          // The hosted page plays audio from this server: allow it to be embedded there.
          res.setHeader('cross-origin-resource-policy', 'cross-origin');
          if (method === 'OPTIONS') {
            res.writeHead(204, {
              'access-control-allow-methods': 'GET, HEAD, POST, PUT, DELETE',
              'access-control-allow-headers': 'content-type, range',
              // A public page reaching a loopback address: browsers that preflight this ask for it by name.
              'access-control-allow-private-network': 'true',
              'access-control-max-age': '600',
            });
            res.end();
            return;
          }
        }
        if (method !== 'GET' && method !== 'HEAD' && !origins.has(req.headers.origin ?? '')) {
          throw new UserError('Requests that change something must come from the Needledrop page.', 403);
        }
        const url = new URL(req.url ?? '/', 'http://local');
        if (url.pathname === '/api' || url.pathname.startsWith('/api/')) await api(req, res, url);
        else await page(req, res, url);
      } catch (err) {
        const status = err instanceof UserError ? err.status : 500;
        const message = err instanceof Error ? err.message : String(err);
        if (status === 500) console.error(err);
        if (res.headersSent) res.destroy();
        else {
          // Unread upload bytes would otherwise hold the connection open.
          if (!req.complete) res.setHeader('connection', 'close');
          json(res, status, { error: message });
        }
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, '127.0.0.1', resolve);
  });
  const port = (server.address() as AddressInfo).port;
  hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  origins = new Set([...[...hosts].map((h) => `http://${h}`), ...(opts.extraOrigins ?? [])]);

  return {
    url: `http://127.0.0.1:${port}`,
    store,
    close: async () => {
      server.closeAllConnections();
      await stems.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.close();
    },
  };
}
