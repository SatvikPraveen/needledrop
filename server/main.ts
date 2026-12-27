/**
 * Entry point: `node server/main.ts [--port 4317] [--open] [--api-only]`.
 *
 * Environment:
 *   NEEDLEDROP_DATA          where decoded sources are kept
 *   NEEDLEDROP_MAX_MINUTES   longest source that is loaded (default 120)
 *   NEEDLEDROP_PAGE_ORIGIN   origin of the hosted page allowed to use this server;
 *                            default: the origin of package.json's "homepage"; "none" allows no hosted page
 *   NEEDLEDROP_FFMPEG, NEEDLEDROP_FFPROBE, NEEDLEDROP_YTDLP   paths to the tools
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startApp } from './http.ts';
import { locateTools } from './tools.ts';

const root = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const value = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

function defaultDataDir(): string {
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Caches', 'needledrop');
  return path.join(process.env['XDG_CACHE_HOME'] ?? path.join(os.homedir(), '.cache'), 'needledrop');
}

const port = Number(value('--port') ?? process.env['NEEDLEDROP_PORT'] ?? 4317);
const apiOnly = flag('--api-only');
const distDir = path.join(root, 'dist');
if (!apiOnly && !existsSync(path.join(distDir, 'index.html'))) {
  console.error('The page has not been built. Run: npm run build   (or use npm start, which builds first)');
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string; homepage?: string };
/** The hosted copy of the page (GitHub Pages) that may use this server, if any. */
function hostedPageOrigin(): string | null {
  const fromEnv = process.env['NEEDLEDROP_PAGE_ORIGIN'];
  if (fromEnv === 'none') return null;
  try {
    const url = new URL(fromEnv ?? pkg.homepage ?? '');
    // A page origin taken from package.json must be https; one set by hand may be anything (tests use http).
    return url.protocol === 'https:' || fromEnv ? url.origin : null;
  } catch {
    return null;
  }
}
const pageOrigin = hostedPageOrigin();

try {
  const tools = await locateTools();
  const app = await startApp({
    dataDir: process.env['NEEDLEDROP_DATA'] ?? defaultDataDir(),
    tools,
    limits: {
      maxSourceSeconds: Number(process.env['NEEDLEDROP_MAX_MINUTES'] ?? 120) * 60,
      maxMediaBytes: 4 * 1024 ** 3,
    },
    port,
    distDir: apiOnly ? null : distDir,
    extraOrigins: [...(apiOnly ? ['http://localhost:5173', 'http://127.0.0.1:5173'] : []), ...(pageOrigin ? [pageOrigin] : [])],
    version: pkg.version,
  });
  console.log(`Needledrop is running at ${app.url}`);
  console.log(`  ffmpeg ${tools.ffmpegVersion}, yt-dlp ${tools.ytdlpVersion ?? 'not installed (links are unavailable; files work)'}`);
  if (tools.ffmpegNote) console.log(`  NOTE: ${tools.ffmpegNote}`);
  console.log(`  decoded sources are kept in ${app.store.dataDir}`);
  if (pageOrigin) console.log(`  pages on ${pageOrigin} may use this server (the hosted copy of the interface); NEEDLEDROP_PAGE_ORIGIN=none turns that off`);
  console.log('  Ctrl+C stops it.');
  if (flag('--open')) spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [app.url], { stdio: 'ignore', detached: true }).unref();
  const stop = () => {
    void app.close().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
} catch (err) {
  const e = err as NodeJS.ErrnoException;
  console.error(e.code === 'EADDRINUSE' ? `Port ${port} is already in use. Is Needledrop already running? Try --port with another number.` : e.message);
  process.exit(1);
}
