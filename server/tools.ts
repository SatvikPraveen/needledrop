import { accessSync, constants } from 'node:fs';
import path from 'node:path';
import { run } from './run.ts';

export interface Tools {
  ffmpeg: string;
  ffprobe: string;
  /** null when yt-dlp is not installed: links cannot be loaded, files still can. */
  ytdlp: string | null;
  ffmpegVersion: string;
  ytdlpVersion: string | null;
}

/** Homebrew's directories are added because an app started from a GUI does not have them on PATH. */
const EXTRA_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'];

function find(name: string, envVar: string): string | null {
  const fromEnv = process.env[envVar];
  if (fromEnv) return fromEnv;
  const dirs = [...(process.env['PATH'] ?? '').split(path.delimiter), ...EXTRA_DIRS].filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not here
    }
  }
  return null;
}

export async function locateTools(): Promise<Tools> {
  const ffmpeg = find('ffmpeg', 'NEEDLEDROP_FFMPEG');
  const ffprobe = find('ffprobe', 'NEEDLEDROP_FFPROBE');
  if (!ffmpeg || !ffprobe) {
    throw new Error('ffmpeg and ffprobe are required and were not found. Install them with: brew install ffmpeg');
  }
  const ytdlp = find('yt-dlp', 'NEEDLEDROP_YTDLP');
  const ff = await run(ffmpeg, ['-version'], { captureStdout: true });
  const ffmpegVersion = /^ffmpeg version (\S+)/.exec(ff.stdout)?.[1] ?? 'unknown';
  let ytdlpVersion: string | null = null;
  if (ytdlp) {
    const y = await run(ytdlp, ['--version'], { captureStdout: true });
    ytdlpVersion = y.code === 0 ? y.stdout.trim() : null;
  }
  return { ffmpeg, ffprobe, ytdlp: ytdlpVersion ? ytdlp : null, ffmpegVersion, ytdlpVersion };
}
