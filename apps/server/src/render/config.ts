import { isLoopbackHost } from '../auth/config.ts';
import { parseOrigin } from './headers.ts';
import { MAX_RENDER_URL_TTL_SECONDS } from './signing.ts';

export interface RenderConfig {
  host: string;
  port: number;
  /** Public base of the render listener, used in minted URLs. */
  origin: string;
  /** Origins allowed to frame outputs (CSP frame-ancestors). */
  appOrigins: string[];
  /** Lifetime of a minted render URL, at most 15 minutes (ADR 0002). */
  urlTtlSeconds: number;
}

type Env = Record<string, string | undefined>;

/** An origin whose host is loopback: browsers treat it as secure without https. */
function isLoopbackOrigin(origin: string): boolean {
  return isLoopbackHost(new URL(origin).hostname);
}

function parsePort(name: string, raw: string): number {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `${name} must be a whole number between 1 and 65535, got "${raw}". Fix it in .env.`,
    );
  }
  return port;
}

export function loadRenderConfig(
  env: Env,
  app: { host: string; port: number },
  auth: { enabled: boolean } = { enabled: false },
): RenderConfig {
  const port = parsePort('RENDER_PORT', env.RENDER_PORT?.trim() || '8788');
  if (port === app.port) {
    throw new Error(`RENDER_PORT and PORT are both ${port}. The render origin needs its own port.`);
  }
  const host = env.RENDER_HOST?.trim() || app.host;
  const loopback = isLoopbackHost(host);

  const rawOrigin = env.RENDER_ORIGIN?.trim();
  if (!rawOrigin && !loopback) {
    throw new Error(
      'RENDER_HOST is not loopback, so set RENDER_ORIGIN to the address browsers use for the render listener.',
    );
  }
  const origin = parseOrigin(rawOrigin || `http://127.0.0.1:${port}`);

  // The Vite dev server and the app port itself (which serves the built UI later). Outside loopback the
  // browser reaches the app by its tailnet and LAN names, which only APP_ORIGINS can know (ADR 0012).
  if (!isLoopbackHost(app.host) && !env.APP_ORIGINS?.trim()) {
    throw new Error(
      'HOST is not loopback, so set APP_ORIGINS to the addresses browsers open the app at, such as ' +
        'https://artscii.<tailnet>.ts.net,https://192.168.1.20. Outputs can be framed only by these.',
    );
  }
  const rawAppOrigins =
    env.APP_ORIGINS?.trim() ||
    [
      'http://localhost:5173',
      'http://127.0.0.1:5173',
      `http://localhost:${app.port}`,
      `http://127.0.0.1:${app.port}`,
    ].join(',');
  const appOrigins = rawAppOrigins
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(parseOrigin);
  // With sign-in on, the session cookie is Secure outside loopback and an https app cannot frame an http
  // render origin, so plain http would fail later and silently. Refuse it at start instead.
  if (auth.enabled) {
    const plain = [origin, ...appOrigins].filter(
      (o) => o.startsWith('http:') && !isLoopbackOrigin(o),
    );
    if (plain.length > 0) {
      throw new Error(
        `Sign-in is on, so ${plain.join(' and ')} must use https: (Tailscale serve or Caddy with tls ` +
          'internal). Plain http works only on loopback.',
      );
    }
  }
  if (appOrigins.includes(origin)) {
    throw new Error(
      'APP_ORIGINS contains RENDER_ORIGIN. An output must never frame another output.',
    );
  }

  const rawTtl = env.RENDER_URL_TTL_SECONDS?.trim() || '600';
  const urlTtlSeconds = Number(rawTtl);
  if (
    !Number.isInteger(urlTtlSeconds) ||
    urlTtlSeconds < 1 ||
    urlTtlSeconds > MAX_RENDER_URL_TTL_SECONDS
  ) {
    throw new Error(
      `RENDER_URL_TTL_SECONDS must be between 1 and ${MAX_RENDER_URL_TTL_SECONDS} (15 minutes, ADR 0002), got "${rawTtl}".`,
    );
  }

  return {
    host,
    port,
    origin,
    appOrigins,
    urlTtlSeconds,
  };
}
