import { AUTH_SESSION_PATH, RENDER_PROBE_PATH, type AuthSession } from '@artscii/shared/auth';

/** api.ts fires this on any 401, so the app asks for the session again and shows the sign-in page. */
export const UNAUTHORIZED_EVENT = 'artscii:unauthorized';

export function isAuthSession(value: unknown): value is AuthSession {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.required === 'boolean' &&
    typeof v.signedIn === 'boolean' &&
    (v.renderOrigin === null || typeof v.renderOrigin === 'string')
  );
}

/**
 * The server's sign-in state. A server without the route (a test harness that registers only some routes) is
 * treated as one without sign-in; the server, not this answer, decides what a request may do.
 */
export async function fetchSession(signal?: AbortSignal): Promise<AuthSession> {
  const res = await fetch(AUTH_SESSION_PATH, { signal: signal ?? null, cache: 'no-store' });
  if (res.status === 404) return { required: false, signedIn: false, renderOrigin: null };
  const body: unknown = await res.json();
  if (!res.ok || !isAuthSession(body)) throw new Error(`session answered ${res.status}`);
  return body;
}

/**
 * Whether this browser reaches the render origin at all. `no-cors` resolves with an opaque answer when the
 * listener answers and rejects on a network or TLS failure, such as a phone without the LAN CA. The probe is
 * an empty 204 and carries no cookie.
 */
export async function probeRenderOrigin(origin: string, signal?: AbortSignal): Promise<boolean> {
  try {
    await fetch(`${origin}${RENDER_PROBE_PATH}`, {
      mode: 'no-cors',
      credentials: 'omit',
      cache: 'no-store',
      signal: signal ?? null,
    });
    return true;
  } catch {
    return signal?.aborted ? true : false;
  }
}
