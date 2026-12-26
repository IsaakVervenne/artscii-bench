import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HEALTH_FILE_NAME } from './health.ts';

/** The repository root; relative paths in .env resolve against it, as the server's DATA_DIR does. */
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

export interface CaptureWorkerConfig {
  /** The ArtSCII API the worker claims jobs from. */
  serverUrl: string;
  /**
   * Where the worker reaches the render listener. The path and signature of a claimed URL are kept; only the
   * origin is swapped, because in Docker the worker reaches the listener by its compose name. It is also
   * the one host the browser may resolve.
   */
  renderOrigin: string;
  workerId: string;
  /** How long to wait between claims while the queue is empty. */
  pollMs: number;
  /**
   * A capture token, sent as a bearer token. Needed once the server has sign-in on (ADR 0012); on a loopback
   * server without sign-in it may stay unset.
   */
  token: string | null;
  /**
   * The name of this capture host, stored with every runtime check result (`check_result.measured_on`): frame
   * rate and memory depend on the machine, so only numbers from the same host compare. Defaults to the
   * hostname; set ARTSCII_CAPTURE_MEASURED_ON when the hostname is a random container id.
   */
  measuredOn: string;
  /**
   * Where export recordings keep their frames until ffmpeg has encoded them: about 2 GB of JPEGs for a 30 s
   * export of all three clips (measured: 72-88 MB landscape and 97-127 MB portrait per 3 s). A folder
   * on disk, because `/tmp` is RAM on some hosts.
   */
  tmpDir: string;
  /**
   * Chromium's own sandbox, from ARTSCII_CAPTURE_CHROMIUM_SANDBOX (`on` or `off`, default `off`, Playwright's
   * default). The capture image sets `on`, which needs deploy/docker/chromium-seccomp.json (ADR 0020).
   */
  chromiumSandbox: boolean;
  /** The health file the claim loop writes for the container's healthcheck (src/health.ts), next to the frames. */
  healthFile: string;
}

type Env = Record<string, string | undefined>;

function origin(name: string, raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(
      `${name} must be an origin like http://127.0.0.1:8788, got "${raw}". Fix it in .env.`,
    );
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${name} must start with http:// or https://, got "${raw}". Fix it in .env.`);
  }
  return url.origin;
}

/**
 * Reads the same .env as the server: PORT, RENDER_PORT and RENDER_ORIGIN give the defaults, so `npm run dev`
 * needs no extra keys. The ARTSCII_CAPTURE_* keys override them.
 */
export function loadWorkerConfig(env: Env = process.env): CaptureWorkerConfig {
  const port = env.PORT?.trim() || '8787';
  const renderPort = env.RENDER_PORT?.trim() || '8788';
  const serverUrl = origin(
    'ARTSCII_CAPTURE_SERVER',
    env.ARTSCII_CAPTURE_SERVER?.trim() || `http://127.0.0.1:${port}`,
  );
  const renderOrigin = origin(
    'ARTSCII_CAPTURE_RENDER_ORIGIN',
    env.ARTSCII_CAPTURE_RENDER_ORIGIN?.trim() ||
      env.RENDER_ORIGIN?.trim() ||
      `http://127.0.0.1:${renderPort}`,
  );
  const rawPoll = env.ARTSCII_CAPTURE_POLL_MS?.trim() || '3000';
  const pollMs = Number(rawPoll);
  if (!Number.isInteger(pollMs) || pollMs < 100 || pollMs > 600_000) {
    throw new Error(`ARTSCII_CAPTURE_POLL_MS must be 100 to 600000, got "${rawPoll}".`);
  }
  const fallbackId = `capture-${os.hostname()}-${process.pid}`.replace(/[^A-Za-z0-9._:-]/g, '-');
  const workerId = env.ARTSCII_CAPTURE_WORKER_ID?.trim() || fallbackId.slice(0, 100);
  if (!/^[A-Za-z0-9._:-]{1,100}$/.test(workerId)) {
    throw new Error('ARTSCII_CAPTURE_WORKER_ID is 1-100 letters, digits or ._:-.');
  }
  const token = env.ARTSCII_CAPTURE_TOKEN?.trim() || null;
  if (token !== null && !/^artscii_[0-9A-Z]{26}_[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new Error(
      'ARTSCII_CAPTURE_TOKEN is not a token: paste the whole artscii_… value from `npm run auth -- create capture`.',
    );
  }
  const measuredOn =
    env.ARTSCII_CAPTURE_MEASURED_ON?.trim() ||
    os
      .hostname()
      .replace(/[^A-Za-z0-9._:-]/g, '-')
      .slice(0, 100) ||
    'unknown';
  if (!/^[A-Za-z0-9._:-]{1,100}$/.test(measuredOn)) {
    throw new Error('ARTSCII_CAPTURE_MEASURED_ON is 1-100 letters, digits or ._:-.');
  }
  const tmpDir = path.resolve(
    REPO_ROOT,
    env.ARTSCII_CAPTURE_TMP_DIR?.trim() || path.join('.cache', 'capture-worker'),
  );
  const rawSandbox = env.ARTSCII_CAPTURE_CHROMIUM_SANDBOX?.trim() || 'off';
  if (rawSandbox !== 'on' && rawSandbox !== 'off') {
    throw new Error(`ARTSCII_CAPTURE_CHROMIUM_SANDBOX is on or off, got "${rawSandbox}".`);
  }
  return {
    serverUrl,
    renderOrigin,
    workerId,
    pollMs,
    token,
    measuredOn,
    tmpDir,
    chromiumSandbox: rawSandbox === 'on',
    healthFile: path.join(tmpDir, HEALTH_FILE_NAME),
  };
}
