/** The server's guards, and loading from a link (served by a local test server: no outside network). */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SourceInfo } from '../../shared/protocol.ts';
import { pcm, signal, signalWav, startRig, upload, waitReady, type Rig } from './helpers.ts';

/** Stands for the copy of the page on GitHub Pages. */
const HOSTED_PAGE = 'https://pages.example';

let rig: Rig;
beforeAll(async () => {
  rig = await startRig([HOSTED_PAGE]);
});
afterAll(async () => {
  await rig.close();
});

/** A request with full control of the Host header, which fetch does not allow. */
function raw(method: string, path: string, headers: Record<string, string>, body?: string): Promise<{ status: number; body: string }> {
  const { port } = new URL(rig.origin);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (c: string) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('requests from other sites are refused', () => {
  const host = () => new URL(rig.origin).host;

  it('a Host header that is not this server (DNS rebinding)', async () => {
    expect((await raw('GET', '/api/sources', { host: 'evil.example:80' })).status).toBe(403);
    expect((await raw('GET', '/api/sources', { host: `evil.example:${new URL(rig.origin).port}` })).status).toBe(403);
    expect((await raw('GET', '/api/sources', { host: host() })).status).toBe(200);
  });

  it('a change without this server’s Origin (cross-site request)', async () => {
    const body = JSON.stringify({ url: 'https://example.com/a.mp3' });
    for (const origin of [undefined, 'https://evil.example', 'null', `http://127.0.0.1:1`]) {
      const res = await raw('POST', '/api/sources', { host: host(), 'content-type': 'text/plain', ...(origin ? { origin } : {}) }, body);
      expect([origin, res.status]).toEqual([origin, 403]);
    }
    expect((await raw('DELETE', '/api/sources/0123456789abcdef', { host: host() })).status).toBe(403);
    expect((await raw('PUT', '/api/sources/upload?name=a.wav', { host: host(), origin: 'https://evil.example' }, 'x')).status).toBe(403);
    expect(await (await fetch(`${rig.origin}/api/sources`)).json()).toEqual([]);
  });

  it('sends no CORS header and a strict content policy', async () => {
    const res = await fetch(`${rig.origin}/api/health`, { headers: { origin: 'https://evil.example' } });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(res.headers.get('content-security-policy')).toContain("connect-src 'self'");
  });
});

describe('the hosted copy of the page', () => {
  const host = () => new URL(rig.origin).host;

  it('is granted CORS by exact origin, and nobody else is', async () => {
    const ok = await fetch(`${rig.origin}/api/health`, { headers: { origin: HOSTED_PAGE } });
    expect(ok.headers.get('access-control-allow-origin')).toBe(HOSTED_PAGE);
    expect(ok.headers.get('vary')).toBe('Origin');
    expect(ok.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    for (const origin of ['https://pages.example.evil.example', 'http://pages.example', 'https://pages.example:8443', 'null']) {
      const res = await fetch(`${rig.origin}/api/health`, { headers: { origin } });
      expect([origin, res.headers.get('access-control-allow-origin')]).toEqual([origin, null]);
      expect(res.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    }
  });

  it('gets its preflight answered, including the loopback permission', async () => {
    const res = await raw('OPTIONS', '/api/sources', { host: host(), origin: HOSTED_PAGE, 'access-control-request-method': 'POST', 'access-control-request-private-network': 'true' });
    expect(res.status).toBe(204);
    const other = await raw('OPTIONS', '/api/sources', { host: host(), origin: 'https://evil.example', 'access-control-request-method': 'POST' });
    expect(other.status).toBe(403);
  });

  it('may make changes; the Host check still applies to it', async () => {
    const bad = await raw('POST', '/api/sources', { host: host(), origin: HOSTED_PAGE }, JSON.stringify({ url: 'not a link' }));
    expect(bad.status).toBe(400); // past the Origin check, refused for its content
    expect((await raw('GET', '/api/health', { host: 'pages.example', origin: HOSTED_PAGE })).status).toBe(403);
  });
});

describe('bad requests', () => {
  const post = (path: string, body: unknown) => fetch(`${rig.origin}${path}`, { method: 'POST', headers: { origin: rig.origin }, body: JSON.stringify(body) });

  it('links must be http or https, and cannot smuggle options to yt-dlp', async () => {
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', '--exec=id', '-o /tmp/x', 'not a link', '']) {
      const res = await post('/api/sources', { url });
      expect([url, res.status]).toEqual([url, 400]);
    }
    expect((await post('/api/sources', { url: 'https://example.com/a', cookiesFromBrowser: 'chrome --exec id' })).status).toBe(400);
  });

  it('ids and paths are checked', async () => {
    expect((await fetch(`${rig.origin}/api/sources/..%2f..%2fetc`)).status).toBe(404);
    expect((await fetch(`${rig.origin}/api/sources/0123456789abcdef`)).status).toBe(404);
    expect((await fetch(`${rig.origin}/api/nothing`)).status).toBe(404);
  });

  it('ranges are checked', async () => {
    const info = await upload(rig, 'r.wav', signalWav(4000, 8000, 1, 16));
    const get = (q: string) => fetch(`${rig.origin}/api/sources/${info.id}/${q}`).then((r) => r.status);
    expect(await get('pcm?start=0&end=4001')).toBe(400);
    expect(await get('pcm?start=10&end=10')).toBe(400);
    expect(await get('pcm?start=-1&end=10')).toBe(400);
    expect(await get('pcm?start=0&end=1e3')).toBe(400);
    expect(await get('peaks?start=0&end=100&buckets=101')).toBe(400);
    expect(await get('peaks?start=0&end=100&buckets=0')).toBe(400);
    expect(await get('peaks?start=0&end=4000&buckets=100')).toBe(200);
    const res = await fetch(`${rig.origin}/api/sources/${info.id}/audio.wav`, { headers: { range: 'bytes=999999-' } });
    expect(res.status).toBe(416);
  });
});

describe('the built page', () => {
  it('is served from its folder only, and a malformed path is a 404, not a server error', async () => {
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const dir = await mkdtemp(path.join(os.tmpdir(), 'needledrop-dist-'));
    await writeFile(path.join(dir, 'index.html'), '<!doctype html><title>t</title>');
    await writeFile(path.join(dir, '..', 'needledrop-outside.txt'), 'outside');
    const site = await startRig([], dir);
    try {
      const host = new URL(site.origin).host;
      const get = async (p: string) => {
        const { port } = new URL(site.origin);
        return new Promise<number>((resolve, reject) => {
          http.get({ host: '127.0.0.1', port, path: p, headers: { host } }, (res) => resolve(res.resume().statusCode ?? 0)).on('error', reject);
        });
      };
      expect(await get('/')).toBe(200);
      expect(await get('/index.html')).toBe(200);
      expect(await get('/missing.js')).toBe(404);
      expect(await get('/%E0%A4%A')).toBe(404);
      expect(await get('/../needledrop-outside.txt')).toBe(404);
      expect(await get('/..%2fneedledrop-outside.txt')).toBe(404);
      expect(await get('/%2e%2e/needledrop-outside.txt')).toBe(404);
    } finally {
      await site.close();
      await rm(dir, { recursive: true, force: true });
      await rm(path.join(dir, '..', 'needledrop-outside.txt'), { force: true });
    }
  });
});

describe('sources', () => {
  it('are listed, survive a restart of the store, and can be deleted', async () => {
    const info = await upload(rig, 'keep.wav', signalWav(8000, 8000, 1, 16));
    const list = (await (await fetch(`${rig.origin}/api/sources`)).json()) as SourceInfo[];
    expect(list.map((s) => s.id)).toContain(info.id);
    expect(info.diskBytes).toBe(8000 * 4 + Math.ceil(8000 / 256) * 8);

    const { Store } = await import('../../server/store.ts');
    const again = new Store(rig.app.store.dataDir, rig.tools, rig.app.store.limits);
    await again.load();
    expect(again.get(info.id)).toMatchObject({ title: 'keep', frames: 8000, state: 'ready' });

    const del = await fetch(`${rig.origin}/api/sources/${info.id}`, { method: 'DELETE', headers: { origin: rig.origin } });
    expect(del.status).toBe(200);
    expect((await fetch(`${rig.origin}/api/sources/${info.id}`)).status).toBe(404);
  });
});

describe('a link', () => {
  let media: http.Server;
  let base: string;
  const wav = signalWav(22050 * 2, 22050, 2, 16);
  beforeAll(async () => {
    media = http.createServer((req, res) => {
      if (req.url === '/song.wav') {
        res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': wav.length });
        res.end(req.method === 'HEAD' ? undefined : wav);
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise<void>((r) => media.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(media.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    media.closeAllConnections();
    media.close();
  });

  const add = async (url: string) => {
    const res = await fetch(`${rig.origin}/api/sources`, { method: 'POST', headers: { origin: rig.origin }, body: JSON.stringify({ url }) });
    expect(res.status).toBe(202);
    return waitReady(rig, ((await res.json()) as SourceInfo).id);
  };

  it('is downloaded by yt-dlp and decoded to the same samples', async () => {
    if (!rig.tools.ytdlp) return;
    const info = await add(`${base}/song.wav`);
    expect(info.error).toBeNull();
    expect(info).toMatchObject({ state: 'ready', frames: 44100, origin: { kind: 'url' }, media: { sampleRate: 22050, channels: 2 } });
    const data = await pcm(rig, info.id, 0, 44100);
    let wrong = 0;
    for (let f = 0; f < 44100; f++) if (data[f * 2] !== signal(f, 0, 16) / 32768 || data[f * 2 + 1] !== signal(f, 1, 16) / 32768) wrong++;
    expect(wrong).toBe(0);
  });

  it('that fails says why, in yt-dlp’s words', async () => {
    if (!rig.tools.ytdlp) return;
    const info = await add(`${base}/missing.wav`);
    expect(info.state).toBe('error');
    expect(info.error).toMatch(/yt-dlp could not load this link: .*404/);
  });
});
