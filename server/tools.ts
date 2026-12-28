import { accessSync, constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from './run.ts';

export interface Tools {
  ffmpeg: string;
  ffprobe: string;
  /** null when yt-dlp is not installed: links cannot be loaded, files still can. */
  ytdlp: string | null;
  ffmpegVersion: string;
  ytdlpVersion: string | null;
  /** null when Demucs is not installed: sources cannot be separated into stems. */
  demucs: string | null;
  /** A sentence for the user when this ffmpeg is older than the one the accuracy tests pass with; null otherwise. */
  ffmpegNote: string | null;
}

/**
 * The accuracy tests pass with ffmpeg 9.1. With ffmpeg 8.0.1 they do not: AAC in
 * M4A and Opus in WebM decode with the encoder's end padding left on (512 and
 * 336 extra frames on a 4 s test file), and an M4A export reads back up to one
 * AAC frame long. Starts are unaffected; ends of such sources are.
 */
export const TESTED_FFMPEG_MAJOR = 9;

/** The note for a version string, or null when the version is new enough or is not a release number (a git build). */
export function ffmpegNote(version: string): string | null {
  const major = /^n?(\d+)\./.exec(version)?.[1];
  if (major === undefined || Number(major) >= TESTED_FFMPEG_MAJOR) return null;
  return `This is ffmpeg ${version}. Needledrop's accuracy tests pass with ffmpeg ${TESTED_FFMPEG_MAJOR} or later; older versions leave a few milliseconds of encoder padding at the end of AAC and WebM audio. Upgrade with: brew upgrade ffmpeg`;
}

/** Homebrew's directories are added because an app started from a GUI does not have them on PATH; ~/.local/bin is where uv and pipx put tools. */
const EXTRA_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local', 'bin')];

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
  // Demucs is only looked for, not started: starting it loads its whole runtime, which takes seconds.
  const demucs = find('demucs', 'NEEDLEDROP_DEMUCS');
  return { ffmpeg, ffprobe, ytdlp: ytdlpVersion ? ytdlp : null, ffmpegVersion, ytdlpVersion, demucs, ffmpegNote: ffmpegNote(ffmpegVersion) };
}
