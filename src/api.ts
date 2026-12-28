/**
 * Calls to the Needledrop server.
 *
 * Served by the server itself, the page calls its own origin (API_BASE is '').
 * The copy on GitHub Pages is built with VITE_API_BASE=http://127.0.0.1:4317: it
 * is only the interface, and calls the server running on the visitor's own machine.
 */
import type { ClipLoudness, MixDoc, MixExportRequest, MixExportResult, MixRender, SavedMix } from '../shared/mix.ts';
import type { BeatGrid } from '../shared/beats.ts';
import type { CookieBrowser, ExportRequest, ExportResult, Health, SavedRange, SourceInfo, StemChoice, StemJob, TempoResult } from '../shared/protocol.ts';

export const API_BASE: string = (import.meta.env['VITE_API_BASE'] as string | undefined) ?? '';
/** True for the copy served from somewhere other than the server (GitHub Pages). */
export const HOSTED = API_BASE !== '';

export class ApiError extends Error {}
/** The server did not answer at all. */
export class Unreachable extends ApiError {}

const UNREACHABLE = HOSTED
  ? `The Needledrop server on this computer is not answering at ${API_BASE}.`
  : 'The Needledrop server is not answering. Is it still running in the terminal?';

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
    res = await fetch(API_BASE + path, init);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new Unreachable(UNREACHABLE);
  }
  if (!res.ok) return fail(res);
  return (await res.json()) as T;
}

async function floats(path: string, signal?: AbortSignal): Promise<Float32Array> {
  let res: Response;
  try {
    res = await fetch(API_BASE + path, signal ? { signal } : undefined);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new Unreachable(UNREACHABLE);
  }
  if (!res.ok) return fail(res);
  return new Float32Array(await res.arrayBuffer());
}

async function blob(path: string): Promise<Blob> {
  let res: Response;
  try {
    res = await fetch(API_BASE + path);
  } catch {
    throw new Unreachable(UNREACHABLE);
  }
  if (!res.ok) return fail(res);
  return res.blob();
}

const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

export const api = {
  health: () => call<Health>('/api/health'),
  sources: () => call<SourceInfo[]>('/api/sources'),
  source: (id: string) => call<SourceInfo>(`/api/sources/${id}`),
  addUrl: (url: string, cookiesFromBrowser: CookieBrowser | null) => call<SourceInfo>('/api/sources', post({ url, cookiesFromBrowser })),
  upload: (file: File) => call<SourceInfo>(`/api/sources/upload?name=${encodeURIComponent(file.name)}`, { method: 'PUT', body: file }),
  remove: (id: string) => call<{ ok: true; removedClips: number }>(`/api/sources/${id}`, { method: 'DELETE' }),
  /** Lowest and highest sample of each of `buckets` slices of [start, end): [lo0, hi0, lo1, hi1, ...]. */
  peaks: (id: string, start: number, end: number, buckets: number, signal?: AbortSignal) =>
    floats(`/api/sources/${id}/peaks?start=${start}&end=${end}&buckets=${buckets}`, signal),
  /** Frames [start, end) as interleaved floats. */
  pcm: (id: string, start: number, end: number, signal?: AbortSignal) => floats(`/api/sources/${id}/pcm?start=${start}&end=${end}`, signal),
  /** Estimate the tempo of frames [start, end). */
  tempo: (id: string, start: number, end: number) => call<TempoResult>(`/api/sources/${id}/tempo`, post({ start, end })),
  /** Keep a beat grid with the source, or remove it with null. */
  setGrid: (id: string, grid: BeatGrid | null) => call<SourceInfo>(`/api/sources/${id}/grid`, { ...post(grid), method: 'PUT' }),
  /** Start separating a source into stems; follow it with `stemJob`. */
  separate: (id: string, choice: StemChoice) => call<StemJob>(`/api/sources/${id}/stems`, post({ choice })),
  stemJob: (id: string) => call<StemJob>(`/api/stems/${id}`),
  /** The separation that is running or was last finished, if any. */
  currentStemJob: () => call<{ job: StemJob | null }>('/api/stems'),
  cancelStems: (id: string) => call<{ ok: true }>(`/api/stems/${id}`, { method: 'DELETE' }),
  /** Replace the source's saved ranges with this list. */
  setRanges: (id: string, ranges: SavedRange[]) => call<SourceInfo>(`/api/sources/${id}/ranges`, { ...post(ranges), method: 'PUT' }),
  audioUrl: (id: string) => `${API_BASE}/api/sources/${id}/audio.wav`,
  export: (id: string, req: ExportRequest) => call<ExportResult>(`/api/sources/${id}/exports`, post(req)),
  exportUrl: (id: string, exportId: string, download = false) => `${API_BASE}/api/sources/${id}/exports/${exportId}${download ? '?download' : ''}`,
  /** The bytes of an exported file. */
  exportBlob: (id: string, exportId: string) => blob(`/api/sources/${id}/exports/${exportId}`),

  mix: () => call<MixDoc>('/api/mix'),
  /** `keepalive`: a change made just before the page is closed or reloaded is still delivered. */
  saveMix: (doc: MixDoc) => call<MixDoc>('/api/mix', { ...post(doc), method: 'PUT', keepalive: true }),
  /** The mix as it would be exported: interleaved floats, and what rendering it measured. */
  previewMix: async (doc: MixDoc, signal: AbortSignal): Promise<{ data: Float32Array; render: MixRender }> => {
    let res: Response;
    try {
      res = await fetch(`${API_BASE}/api/mix/preview`, { ...post(doc), signal });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') throw err;
      throw new Unreachable(UNREACHABLE);
    }
    if (!res.ok) return fail(res);
    const render = JSON.parse(res.headers.get('x-needledrop-render') ?? 'null') as MixRender | null;
    if (!render) throw new ApiError('The server did not say what it rendered.');
    return { data: new Float32Array(await res.arrayBuffer()), render };
  },
  savedMixes: () => call<SavedMix[]>('/api/mix/saved'),
  /** Keep a mix under a name; a mix already saved under that name is replaced. */
  saveMixAs: (name: string, mix: MixDoc) => call<SavedMix>('/api/mix/saved', post({ name, mix })),
  /** Make a saved mix the working mix. `dropped`: clips left out because their source is gone. */
  loadSavedMix: (id: string) => call<{ mix: MixDoc; name: string; dropped: number }>(`/api/mix/saved/${id}/load`, { method: 'POST' }),
  deleteSavedMix: (id: string) => call<{ ok: true }>(`/api/mix/saved/${id}`, { method: 'DELETE' }),
  /** Loudness of each clip as it sounds in the mix. */
  clipLoudness: (doc: MixDoc) => call<ClipLoudness[]>('/api/mix/loudness', post(doc)),
  exportMix: (req: MixExportRequest) => call<MixExportResult>('/api/mix/exports', post(req)),
  mixExportUrl: (exportId: string, download = false) => `${API_BASE}/api/mix/exports/${exportId}${download ? '?download' : ''}`,
  mixExportBlob: (exportId: string) => blob(`/api/mix/exports/${exportId}`),
};
