import { spawn } from 'node:child_process';

export interface RunOptions {
  signal?: AbortSignal;
  /** Called for each complete line of standard output. */
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
  /** Keep standard output and return it (off by default: it can be large). */
  captureStdout?: boolean;
}

export interface RunResult {
  code: number;
  stdout: string;
  /** The last lines of standard error. */
  stderr: string;
}

const STDERR_TAIL = 4000;

/** Run a program without a shell. Arguments are passed as given: nothing is interpreted. */
export function run(cmd: string, args: readonly string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], signal: opts.signal });
    let stdout = '';
    let stderr = '';
    const lines = (stream: NodeJS.ReadableStream, each: ((line: string) => void) | undefined, keep: (chunk: string) => void) => {
      let rest = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        keep(chunk);
        if (!each) return;
        rest += chunk;
        const parts = rest.split(/\r?\n|\r/);
        rest = parts.pop() ?? '';
        for (const p of parts) each(p);
      });
      stream.on('end', () => {
        if (each && rest !== '') each(rest);
      });
    };
    lines(child.stdout, opts.onStdoutLine, (c) => {
      if (opts.captureStdout) stdout += c;
    });
    lines(child.stderr, opts.onStderrLine, (c) => {
      stderr = (stderr + c).slice(-STDERR_TAIL);
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

/** The last non-empty line of a program's error output, for showing to the user. */
export function lastLine(text: string): string {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.at(-1) ?? '';
}
