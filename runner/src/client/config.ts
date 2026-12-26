// The standalone runner's own settings, on top of the T3 settings in ../t3cli/config.ts. On a T3 host they
// come from the runner's env file (deploy/runner/runner.env.example), which the service file or start script
// passes to Node; nothing here is read from the repo's .env, which belongs to the server.
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { RUNNER_CLAIM_WAIT_MS } from '@artscii/shared/runner';

type Env = Record<string, string | undefined>;

/** `artscii_<ULID>_<43 base64url characters>` (ADR 0012). Checked here so a pasted typo fails at start. */
const TOKEN_PATTERN = /^artscii_[0-9A-HJKMNP-TV-Z]{26}_[A-Za-z0-9_-]{43}$/;

export interface ClientConfig {
  serverUrl: string;
  /** Never logged or printed: only the HTTP client's Authorization header holds it. */
  token: string;
  workerId: string;
  claimWaitMs: number;
  /** How often a running turn is polled; 15 s unless a test shortens it. */
  pollMs: number | undefined;
}

export function isLoopbackName(raw: string): boolean {
  const host = raw
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1');
  if (host === 'localhost') return true;
  if (isIP(host) === 4) return host.startsWith('127.');
  return host === '::1';
}

/** The server's origin. Plain http only to this machine: elsewhere the token would cross the network in the clear. */
export function parseServerUrl(raw: string | undefined): string {
  const value = raw?.trim();
  if (!value) {
    throw new Error(
      'ARTSCII_SERVER_URL is not set: put the server address in the runner env file, such as https://artscii.<tailnet>.ts.net.',
    );
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(
      `ARTSCII_SERVER_URL "${value}" is not a URL, such as https://artscii.<tailnet>.ts.net.`,
    );
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackName(url.hostname))) {
    throw new Error(
      `ARTSCII_SERVER_URL must use https:// unless the server runs on this machine (${url.origin}); the runner token would otherwise travel in the clear.`,
    );
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== '/' && url.pathname !== '')
  ) {
    throw new Error(
      'ARTSCII_SERVER_URL takes the origin only, such as https://artscii.<tailnet>.ts.net, without a path or query.',
    );
  }
  return url.origin;
}

/** The token from ARTSCII_RUNNER_TOKEN_FILE (preferred: a file only the T3 user reads) or ARTSCII_RUNNER_TOKEN. */
export function readToken(
  env: Env,
  read: (file: string) => string = (f) => readFileSync(f, 'utf8'),
): string {
  const file = env.ARTSCII_RUNNER_TOKEN_FILE?.trim();
  let token: string;
  if (file) {
    try {
      token = read(file).trim();
    } catch (err) {
      const code = (err as { code?: string }).code ?? 'unreadable';
      throw new Error(`ARTSCII_RUNNER_TOKEN_FILE ${file} could not be read (${code}).`, {
        cause: err,
      });
    }
  } else {
    token = env.ARTSCII_RUNNER_TOKEN?.trim() ?? '';
  }
  if (!token) {
    throw new Error(
      'No runner token: make one in Settings → Sign-in and tokens (kind runner, this host) and put it in the file ' +
        'ARTSCII_RUNNER_TOKEN_FILE names.',
    );
  }
  // The message names the source, never the value.
  if (!TOKEN_PATTERN.test(token)) {
    throw new Error(
      `The runner token from ${file ? 'ARTSCII_RUNNER_TOKEN_FILE' : 'ARTSCII_RUNNER_TOKEN'} is not an ArtSCII token (artscii_<id>_<secret>); copy it again.`,
    );
  }
  return token;
}

export function loadClientConfig(env: Env = process.env, hostId: string): ClientConfig {
  const pollRaw = env.ARTSCII_RUNNER_POLL_MS?.trim();
  let pollMs: number | undefined;
  if (pollRaw) {
    pollMs = Number(pollRaw);
    if (!Number.isInteger(pollMs) || pollMs < 100) {
      throw new Error(
        `ARTSCII_RUNNER_POLL_MS "${pollRaw}" must be a whole number of milliseconds, at least 100.`,
      );
    }
  }
  return {
    serverUrl: parseServerUrl(env.ARTSCII_SERVER_URL),
    token: readToken(env),
    // One per process: a second runner started by mistake for the same host never passes for this one. Each claim
    // slot adds its own `:slot<N>` (slotWorkerId in ./loop.ts), so this stays under the API's 100 characters.
    workerId: `runner:${hostId.slice(0, 40)}:${os
      .hostname()
      .replace(/[^A-Za-z0-9.-]/g, '-')
      .slice(0, 30)}:${randomBytes(3).toString('hex')}`,
    claimWaitMs: RUNNER_CLAIM_WAIT_MS,
    pollMs,
  };
}
