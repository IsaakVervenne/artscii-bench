import { isIP } from 'node:net';

// ADR 0012: sign-in is on whenever the API listens outside loopback, and nothing can turn it off there.
// ARTSCII_AUTH=on also turns it on for a loopback listener, which a reverse proxy on the same machine needs.

export interface AuthConfig {
  enabled: boolean;
  /** Secure and the __Host- prefix: on when the listener is not loopback (browsers then need https). */
  secureCookie: boolean;
  cookieName: string;
}

type Env = Record<string, string | undefined>;

export const SECURE_COOKIE_NAME = '__Host-artscii_session';
export const LOOPBACK_COOKIE_NAME = 'artscii_session';

/** A loopback name or address: `localhost`, 127.0.0.0/8 or ::1, with or without brackets. */
export function isLoopbackHost(raw: string): boolean {
  const host = raw
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1');
  if (host === 'localhost') return true;
  if (isIP(host) === 4) return host.startsWith('127.');
  if (isIP(host) === 6) return host === '::1' || host === '0:0:0:0:0:0:0:1';
  return false;
}

export function loadAuthConfig(env: Env, appHost: string): AuthConfig {
  const raw = env.ARTSCII_AUTH?.trim().toLowerCase() || 'auto';
  if (raw !== 'auto' && raw !== 'on') {
    throw new Error(
      `ARTSCII_AUTH must be "auto" or "on", got "${env.ARTSCII_AUTH}". Sign-in cannot be switched off: ` +
        'it is off only while HOST is a loopback address.',
    );
  }
  const loopback = isLoopbackHost(appHost);
  const enabled = raw === 'on' || !loopback;
  const secureCookie = !loopback;
  return {
    enabled,
    secureCookie,
    cookieName: secureCookie ? SECURE_COOKIE_NAME : LOOPBACK_COOKIE_NAME,
  };
}
