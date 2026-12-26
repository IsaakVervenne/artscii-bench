import type { AuthConfig } from './config.ts';

/** The value of one cookie in a Cookie header, or undefined. The first one wins, as browsers send the most specific first. */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

/**
 * Host-only (no Domain), so the cookie never reaches another tailnet name such as the render host. HttpOnly,
 * so no script reads it; SameSite=Strict; Secure with the __Host- prefix outside loopback.
 */
export function sessionCookie(config: AuthConfig, value: string, maxAgeSeconds: number): string {
  const parts = [
    `${config.cookieName}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (config.secureCookie) parts.push('Secure');
  return parts.join('; ');
}

export function clearedSessionCookie(config: AuthConfig): string {
  return sessionCookie(config, '', 0);
}
