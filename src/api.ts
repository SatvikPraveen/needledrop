/** Calls to the local server. Every request goes to this page's own origin. */
import type { CookieBrowser, ExportRequest, ExportResult, Health, SourceInfo } from '../shared/protocol.ts';

export class ApiError extends Error {}

async function fail(res: Response): Promise<never> {
  let message = `The server answered ${res.status}.`;
  try {
    const body = (await res.json()) as { error?: string };
    if (body.error) message = body.error;
  } catch {
    // keep the status message
  }
  throw new ApiError(message);
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiError('The Needledrop server is not answering. Is it still running in the terminal?');
  }
  if (!res.ok) return fail(res);
  return (await res.json()) as T;
}

async function floats(path: string, signal?: AbortSignal): Promise<Float32Array> {
  let res: Response;
  try {
    res = await fetch(path, signal ? { signal } : undefined);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiError('The Needledrop server is not answering. Is it still running in the terminal?');
  }
  if (!res.ok) return fail(res);
  return new Float32Array(await res.arrayBuffer());
}

const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

export const api = {
  health: () => call<Health>('/api/health'),
  sources: () => call<SourceInfo[]>('/api/sources'),
  source: (id: string) => call<SourceInfo>(`/api/sources/${id}`),
  addUrl: (url: string, cookiesFromBrowser: CookieBrowser | null) => call<SourceInfo>('/api/sources', post({ url, cookiesFromBrowser })),
  upload: (file: File) => call<SourceInfo>(`/api/sources/upload?name=${encodeURIComponent(file.name)}`, { method: 'PUT', body: file }),
  remove: (id: string) => call<{ ok: true }>(`/api/sources/${id}`, { method: 'DELETE' }),
  /** Lowest and highest sample of each of `buckets` slices of [start, end): [lo0, hi0, lo1, hi1, ...]. */
  peaks: (id: string, start: number, end: number, buckets: number, signal?: AbortSignal) =>
    floats(`/api/sources/${id}/peaks?start=${start}&end=${end}&buckets=${buckets}`, signal),
  /** Frames [start, end) as interleaved floats. */
  pcm: (id: string, start: number, end: number, signal?: AbortSignal) => floats(`/api/sources/${id}/pcm?start=${start}&end=${end}`, signal),
  audioUrl: (id: string) => `/api/sources/${id}/audio.wav`,
  export: (id: string, req: ExportRequest) => call<ExportResult>(`/api/sources/${id}/exports`, post(req)),
  exportUrl: (id: string, exportId: string, download = false) => `/api/sources/${id}/exports/${exportId}${download ? '?download' : ''}`,
};
