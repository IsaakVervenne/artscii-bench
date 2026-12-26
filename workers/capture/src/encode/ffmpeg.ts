// Where ffmpeg comes from (ADR 0016) and how it runs, bounded (ADR 0017). `.npmrc` sets ignore-scripts, so a
// package that downloads its binary in a postinstall script (ffmpeg-static) would install nothing.
// @ffmpeg-installer ships the static binary inside a per-platform package instead, which `npm ci` unpacks like any
// other file.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { childEnv } from '../child-env.ts';

type Env = Record<string, string | undefined>;

export const FFMPEG_MISSING_HINT =
  'ffmpeg is missing, so this worker records no GIF or MP4. `npm ci` installs it with @ffmpeg-installer/ffmpeg ' +
  'on Linux, Windows and macOS; on another platform set ARTSCII_FFMPEG to an ffmpeg with libx264 in .env.';

export interface FfmpegLocation {
  path: string;
  source: 'ARTSCII_FFMPEG' | '@ffmpeg-installer' | 'PATH';
}

function answers(bin: string): boolean {
  const probe = spawnSync(bin, ['-hide_banner', '-version'], {
    stdio: 'ignore',
    timeout: 10_000,
    env: childEnv(),
  });
  return probe.status === 0;
}

/** ARTSCII_FFMPEG first, then the npm package's binary, then `ffmpeg` on PATH; null when none answers. */
export function findFfmpeg(env: Env = process.env): FfmpegLocation | null {
  const configured = env.ARTSCII_FFMPEG?.trim();
  if (configured) {
    if (!existsSync(configured) || !answers(configured)) {
      throw new Error(
        `ARTSCII_FFMPEG is "${configured}", which does not run. Point it at an ffmpeg binary or remove it from .env.`,
      );
    }
    return { path: configured, source: 'ARTSCII_FFMPEG' };
  }
  try {
    // The package throws a plain string on a platform it has no binary for.
    const installed = (
      createRequire(import.meta.url)('@ffmpeg-installer/ffmpeg') as { path: string }
    ).path;
    if (existsSync(installed) && answers(installed))
      return { path: installed, source: '@ffmpeg-installer' };
  } catch {
    // Fall through to PATH.
  }
  return answers('ffmpeg') ? { path: 'ffmpeg', source: 'PATH' } : null;
}

/** The last part of ffmpeg's error output, enough to say why an encode failed. */
const STDERR_KEEP = 4000;

/**
 * What one ffmpeg may use (ADR 0017). A clip's encode needs about 450 MiB at most (x264 on 4 threads at
 * 1080x1920); the 2026-12-02 runaway reached 17.4 GiB within two minutes.
 */
export interface FfmpegLimits {
  /** Resident memory; a watchdog reads it from /proc every 200 ms on Linux and kills ffmpeg above it. */
  rssBytes: number;
  /** Address space, set with `ulimit -v` before ffmpeg starts, so the kernel refuses more; Linux only. */
  addressSpaceBytes: number;
  /** Wall clock for this one ffmpeg, independent of the job's deadline. */
  timeoutMs: number;
}

export const FFMPEG_LIMITS: Omit<FfmpegLimits, 'timeoutMs'> = {
  rssBytes: 2 * 1024 ** 3,
  addressSpaceBytes: 8 * 1024 ** 3,
};

/** One encode's wall clock: ffmpeg on a slow CPU runs a 1080x1920 H.264 clip at a few times real time. */
export function ffmpegTimeoutMs(durationMs: number): number {
  return 20_000 + durationMs * 6;
}

const WATCH_MS = 200;

/** VmRSS of a process in bytes, from /proc; null when it cannot be read (not Linux, or the process is gone). */
function rssOf(pid: number): number | null {
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    const kb = /^VmRSS:\s+(\d+)\s+kB/m.exec(status)?.[1];
    return kb === undefined ? null : Number(kb) * 1024;
  } catch {
    return null;
  }
}

/**
 * Runs ffmpeg in `cwd` and resolves when it exits 0. `-n` refuses to overwrite a file; every encode writes into a
 * fresh temporary folder anyway. ffmpeg is killed with SIGKILL when the job's signal fires, when its own timeout
 * passes, or when it uses more memory than `limits` allow. On Linux it starts under `ulimit -v`, so even a
 * runaway the watchdog misses between two reads stops at the address-space cap. ffmpeg (and the shell before it) gets
 * the allowlisted environment of child-env.ts, never the worker's capture token.
 */
export function runFfmpeg(
  bin: string,
  args: readonly string[],
  options: { cwd: string; signal: AbortSignal; limits: FfmpegLimits },
): Promise<void> {
  const { limits } = options;
  const full = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-n', ...args];
  const linux = process.platform === 'linux';
  // `exec` replaces the shell, so the pid below is ffmpeg's own and the watchdog reads the right process.
  const [command, argv] = linux
    ? [
        '/bin/sh',
        [
          '-c',
          'ulimit -v "$0" && exec "$@"',
          String(Math.floor(limits.addressSpaceBytes / 1024)),
          bin,
          ...full,
        ],
      ]
    : [bin, full];
  return new Promise((resolve, reject) => {
    const child = spawn(command, argv, {
      cwd: options.cwd,
      env: childEnv(),
      stdio: ['ignore', 'ignore', 'pipe'],
      signal: options.signal,
      killSignal: 'SIGKILL',
      windowsHide: true,
    });
    let stderr = '';
    let killedFor: string | null = null;
    const kill = (why: string) => {
      if (killedFor) return;
      killedFor = why;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(
      () => kill(`it ran longer than ${Math.round(limits.timeoutMs / 1000)} s`),
      limits.timeoutMs,
    );
    const watch = linux
      ? setInterval(() => {
          const rss = child.pid === undefined ? null : rssOf(child.pid);
          if (rss !== null && rss > limits.rssBytes) {
            kill(
              `it used ${Math.round(rss / 1024 ** 2)} MiB, more than ${Math.round(limits.rssBytes / 1024 ** 2)} MiB`,
            );
          }
        }, WATCH_MS)
      : undefined;
    const stop = () => {
      clearTimeout(timer);
      if (watch) clearInterval(watch);
    };
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_KEEP);
    });
    child.on('error', (error) => {
      stop();
      reject(error);
    });
    child.on('close', (code, signal) => {
      stop();
      if (code === 0 && !killedFor) resolve();
      else if (killedFor) reject(new Error(`ffmpeg was stopped because ${killedFor}.`));
      else
        reject(
          new Error(
            `ffmpeg stopped (${signal ?? `exit ${code}`}): ${stderr.trim() || 'no error output'}`,
          ),
        );
    });
  });
}
