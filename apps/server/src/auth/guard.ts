import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AuthConfig } from './config.ts';
import { isLoopbackHost } from './config.ts';
import { readCookie } from './cookies.ts';
import type { AuthStore } from './store.ts';

/**
 * Who may call a route, set as `config: { auth }` when it is registered. A route without it is `ui`, so a new
 * route is closed by default: `public` has to be written out.
 */
export type RouteAuth = 'public' | 'ui' | 'runner' | 'capture';

declare module 'fastify' {
  interface FastifyContextConfig {
    auth?: RouteAuth;
  }
}

export type AuthContext =
  /** Sign-in is off: a loopback listener and a direct loopback request. */
  | { kind: 'local' }
  | { kind: 'session'; sessionId: string; tokenId: string }
  | { kind: 'runner'; tokenId: string; hostId: string }
  | { kind: 'capture'; tokenId: string }
  /** A public route called without a session. */
  | { kind: 'anonymous' };

export interface AuthService {
  config: AuthConfig;
  /** Null only in tests that build an app without a database; sign-in is then off and no token works. */
  store: AuthStore | null;
}

/** Sign-in off and no tokens: what `buildApp()` uses when a test passes nothing. */
export const LOCAL_AUTH: AuthService = {
  config: { enabled: false, secureCookie: false, cookieName: 'artscii_session' },
  store: null,
};

const contexts = new WeakMap<FastifyRequest, AuthContext>();

export function authOf(request: FastifyRequest): AuthContext {
  return contexts.get(request) ?? { kind: 'anonymous' };
}

const rechecks = new WeakMap<FastifyRequest, () => boolean>();

/**
 * Whether the session or runner token a request came with still holds: false once its token is revoked, the
 * browser signed out or it expired. A response that stays open, such as the board's event stream, asks this while it runs, so a
 * revoked session does not keep receiving data until the connection drops.
 */
export function stillAuthorized(request: FastifyRequest): boolean {
  return rechecks.get(request)?.() ?? true;
}

export const SIGN_IN_FIRST =
  'Sign in first: open ArtSCII in the browser and enter a UI token. Make one with npm run auth -- create ui.';
export const RUNNER_TOKEN_NEEDED =
  'This route is for the artscii-runner: send its runner token as `Authorization: Bearer <token>`.';
export const CAPTURE_TOKEN_NEEDED =
  'This route is for the capture worker: set ARTSCII_CAPTURE_TOKEN to a capture token.';
export const PROXIED_WITHOUT_AUTH =
  'This server listens on loopback without sign-in, so it answers only direct requests to localhost or ' +
  '127.0.0.1. To reach it through a proxy or another host name, set ARTSCII_AUTH=on and sign in.';

/**
 * Headers a reverse proxy adds. A loopback listener without sign-in refuses them (ADR 0012). A proxy that keeps
 * `Host: localhost` and sends only one of them still gives itself away, so every common one is on the list.
 * Runner routes return before this check, the render listener is a separate app, and the Vite dev proxy sends
 * none of them.
 */
const PROXY_HEADERS = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-real-ip',
  'via',
];

/** `Host: localhost:5173` → `localhost`; `[::1]:8787` → `[::1]`. */
function hostName(header: string | undefined): string {
  if (!header) return '';
  if (header.startsWith('[')) return header.slice(0, header.indexOf(']') + 1);
  return header.split(':')[0]!;
}

function bearer(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1]! : null;
}

async function refuse(reply: FastifyReply, status: 401 | 403, error: string): Promise<void> {
  await reply.code(status).header('cache-control', 'no-store').send({ error });
}

/** The live session behind the request's cookie, or null. */
export function sessionOf(
  service: AuthService,
  request: FastifyRequest,
): { sessionId: string; tokenId: string } | null {
  if (!service.store) return null;
  const value = readCookie(request.headers.cookie, service.config.cookieName);
  return value ? service.store.verifySession(value) : null;
}

/**
 * One onRequest hook for every route, the 404s included. It runs after the state-change guard, so a refused
 * write never reaches the token check.
 */
export function registerAuthGuard(app: FastifyInstance, service: AuthService): void {
  const { config, store } = service;

  app.addHook('onRequest', async (request, reply) => {
    const scope: RouteAuth = request.routeOptions.config?.auth ?? 'ui';

    // A runner always proves its host with its token, also on loopback: the host comes from nowhere else.
    if (scope === 'runner') {
      const raw = bearer(request);
      const identity = raw && store ? store.verifyToken(raw, 'runner') : null;
      if (!raw || !store || !identity || identity.hostId === null) {
        return refuse(reply, 401, RUNNER_TOKEN_NEEDED);
      }
      contexts.set(request, { kind: 'runner', tokenId: identity.tokenId, hostId: identity.hostId });
      // A claim's long poll asks this while it waits, so a token revoked meanwhile is handed no job.
      rechecks.set(request, () => store.verifyToken(raw, 'runner')?.tokenId === identity.tokenId);
      return;
    }

    if (!config.enabled) {
      // A proxy on this machine would make every tailnet request look local; refuse instead of trusting it.
      const proxied = PROXY_HEADERS.some((h) => request.headers[h] !== undefined);
      if (proxied || !isLoopbackHost(hostName(request.headers.host))) {
        return refuse(reply, 403, PROXIED_WITHOUT_AUTH);
      }
      contexts.set(request, { kind: 'local' });
      return;
    }

    if (scope === 'public') {
      const session = sessionOf(service, request);
      contexts.set(request, session ? { kind: 'session', ...session } : { kind: 'anonymous' });
      return;
    }

    if (scope === 'capture') {
      const raw = bearer(request);
      const identity = raw && store ? store.verifyToken(raw, 'capture') : null;
      if (!identity) return refuse(reply, 401, CAPTURE_TOKEN_NEEDED);
      contexts.set(request, { kind: 'capture', tokenId: identity.tokenId });
      return;
    }

    // `ui`: the session cookie and nothing else. A bearer token, even a UI one, does not open the UI's routes.
    const session = sessionOf(service, request);
    if (!session) return refuse(reply, 401, SIGN_IN_FIRST);
    contexts.set(request, { kind: 'session', ...session });
    rechecks.set(request, () => sessionOf(service, request)?.sessionId === session.sessionId);
  });
}
