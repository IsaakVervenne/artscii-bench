// Walks every route the server registers and proves that, with sign-in on, none answers without the right kind
// of credential. A new route is `ui` unless it says otherwise, so it lands in this walk without anyone listing
// it; only the public list below is written by hand, and a route added to it needs a reason in ADR 0012.
import type { InjectOptions } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BOARD_STREAM_PATH } from '@artscii/shared/batches';
import { STATE_CHANGE_HEADERS } from '@artscii/shared/security';
import { registeredRoutes, type RegisteredRoute } from '../app.ts';
import type { UiBundle } from '../ui/static.ts';
import { PROXIED_WITHOUT_AUTH } from './guard.ts';
import { buildFullApp, makeToken, signIn, type FullApp } from './test-helpers.ts';

// HEAD twins of these GETs, which Fastify adds by itself, are public too and left out of the comparison.
const PUBLIC = [
  'GET /api/health',
  'GET /api/auth/session',
  'POST /api/auth/sign-in',
  'POST /api/auth/sign-out',
].sort();

function request(route: RegisteredRoute, headers: Record<string, string> = {}): InjectOptions {
  const url = route.url.replace(/:[A-Za-z]+/g, '01KAAAAAAAAAAAAAAAAAAAAAAA');
  const write = !['GET', 'HEAD', 'OPTIONS'].includes(route.method);
  return {
    method: route.method as 'GET',
    url,
    headers: { ...(write ? STATE_CHANGE_HEADERS : {}), ...headers },
    ...(write ? { payload: {} } : {}),
  };
}

let full: FullApp;

afterEach(async () => {
  await full.cleanup();
});

describe('with sign-in on (HOST=0.0.0.0)', () => {
  let routes: readonly RegisteredRoute[];

  beforeEach(async () => {
    full = buildFullApp({ host: '0.0.0.0' });
    await full.app.ready();
    routes = registeredRoutes(full.app);
  });

  it('sees the whole API, so the walk below means something', () => {
    // Every route module in api-routes.ts adds at least one route; 40 is well below today's count.
    expect(routes.length).toBeGreaterThan(40);
    for (const prefix of [
      '/api/runs',
      '/api/scoring',
      '/api/settings',
      '/api/capture-jobs',
      '/api/export-jobs',
      '/api/runner',
    ]) {
      expect(
        routes.some((r) => r.url.startsWith(prefix)),
        prefix,
      ).toBe(true);
    }
    const publicRoutes = routes
      .filter((r) => r.auth === 'public' && r.method !== 'HEAD')
      .map((r) => `${r.method} ${r.url}`)
      .sort();
    expect(publicRoutes).toEqual(PUBLIC);
  });

  it('refuses every non-public route without a credential', async () => {
    for (const route of routes.filter((r) => r.auth !== 'public')) {
      const res = await full.app.inject(request(route));
      expect(res.statusCode, `${route.method} ${route.url}`).toBe(401);
      expect(res.headers['cache-control']).toBe('no-store');
    }
  });

  it('refuses a made-up route too, instead of saying it does not exist', async () => {
    const res = await full.app.inject({ method: 'GET', url: '/api/not-a-route' });
    expect(res.statusCode).toBe(401);
  });

  it('opens UI routes with a session only, and runner and capture routes with their own tokens only', async () => {
    const cookie = await signIn(full.app, makeToken(full.store, { kind: 'ui', label: 'phone' }));
    const ui = makeToken(full.store, { kind: 'ui', label: 'laptop' });
    const runner = makeToken(full.store, { kind: 'runner', label: 'r', hostId: 'studio' });
    const capture = makeToken(full.store, { kind: 'capture', label: 'c' });
    const credentials = {
      session: { cookie },
      'ui bearer': { authorization: `Bearer ${ui}` },
      runner: { authorization: `Bearer ${runner}` },
      capture: { authorization: `Bearer ${capture}` },
    } as const;
    const opens: Record<string, keyof typeof credentials> = {
      ui: 'session',
      runner: 'runner',
      capture: 'capture',
    };

    for (const route of routes.filter((r) => r.auth !== 'public')) {
      for (const [name, headers] of Object.entries(credentials)) {
        // The live board stream never ends once it is open; its refusals are still checked.
        const allowed = opens[route.auth] === name;
        if (allowed && route.url === BOARD_STREAM_PATH) continue;
        const res = await full.app.inject(request(route, headers));
        const where = `${route.method} ${route.url} with ${name}`;
        if (allowed) expect(res.statusCode, where).not.toBe(401);
        else expect(res.statusCode, where).toBe(401);
      }
    }
  });

  it('still asks for the state-change header before anything else', async () => {
    const res = await full.app.inject({ method: 'POST', url: '/api/auth/sign-in', payload: {} });
    expect(res.statusCode).toBe(403);
  });
});

describe('with sign-in off (HOST=127.0.0.1)', () => {
  beforeEach(async () => {
    full = buildFullApp({ host: '127.0.0.1' });
    await full.app.ready();
  });

  it('opens the UI routes to a direct loopback request', async () => {
    for (const route of registeredRoutes(full.app).filter((r) => r.auth === 'ui')) {
      if (route.url === BOARD_STREAM_PATH) continue;
      const res = await full.app.inject(request(route, { host: '127.0.0.1:8787' }));
      expect(res.statusCode, `${route.method} ${route.url}`).not.toBe(401);
      expect(res.statusCode, `${route.method} ${route.url}`).not.toBe(403);
    }
  });

  it('refuses a request through a proxy or under another host name', async () => {
    for (const headers of [
      { host: 'artscii.tail.ts.net' },
      { host: '192.168.1.20:8787' },
      { host: 'localhost:5173', 'x-forwarded-for': '100.64.0.7' },
      { host: '127.0.0.1:8787', forwarded: 'for=100.64.0.7' },
      { host: '127.0.0.1:8787', 'x-forwarded-host': 'artscii.tail.ts.net' },
    ]) {
      const res = await full.app.inject({ method: 'GET', url: '/api/runs', headers });
      expect(res.statusCode, JSON.stringify(headers)).toBe(403);
      expect(res.json<{ error: string }>().error).toBe(PROXIED_WITHOUT_AUTH);
    }
  });

  // A proxy that keeps `Host: localhost` and adds only one of these would otherwise pass. The names are
  // sent in mixed case, since a proxy may write them that way and the check must not depend on it.
  it.each([
    ['X-Forwarded-Proto', 'https'],
    ['X-Forwarded-Port', '443'],
    ['Via', '1.1 caddy'],
  ])('refuses a loopback request that carries only %s', async (name, value) => {
    const res = await full.app.inject({
      method: 'GET',
      url: '/api/runs',
      headers: { host: 'localhost:5173', [name]: value },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json<{ error: string }>().error).toBe(PROXIED_WITHOUT_AUTH);
  });

  it('still needs a runner token on runner routes, since the host comes from it', async () => {
    const res = await full.app.inject({
      method: 'POST',
      url: '/api/runner/claim',
      headers: STATE_CHANGE_HEADERS,
      payload: { workerId: 'w' },
    });
    expect(res.statusCode).toBe(401);
  });
});

// The app image serves the built UI. Its two routes are public (ADR 0020) and add nothing else.
describe('with the built UI (ARTSCII_UI_DIR)', () => {
  const ui: UiBundle = {
    index: Buffer.from('<!doctype html><title>ArtSCII</title>'),
    assets: new Map([['index-abc.js', { body: Buffer.from('1'), type: 'text/javascript' }]]),
  };

  it('adds only GET / and GET /assets/* to the public routes', async () => {
    full = buildFullApp({ host: '0.0.0.0', ui });
    await full.app.ready();
    const publicRoutes = registeredRoutes(full.app)
      .filter((r) => r.auth === 'public' && r.method !== 'HEAD')
      .map((r) => `${r.method} ${r.url}`)
      .sort();
    expect(publicRoutes).toEqual([...PUBLIC, 'GET /', 'GET /assets/*'].sort());
    expect((await full.app.inject({ method: 'GET', url: '/' })).statusCode).toBe(200);
    // Any other path is still closed, not a fallback to the page.
    expect((await full.app.inject({ method: 'GET', url: '/settings' })).statusCode).toBe(401);
  });

  it('still refuses a proxied request while sign-in is off', async () => {
    full = buildFullApp({ host: '127.0.0.1', ui });
    const res = await full.app.inject({
      method: 'GET',
      url: '/',
      headers: { host: '127.0.0.1:8787', 'x-forwarded-for': '100.64.0.7' },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('ARTSCII_AUTH', () => {
  it('turns sign-in on for a loopback listener behind a local proxy', async () => {
    full = buildFullApp({ host: '127.0.0.1', env: { ARTSCII_AUTH: 'on' } });
    const res = await full.app.inject({
      method: 'GET',
      url: '/api/runs',
      headers: { 'x-forwarded-for': '100.64.0.7' },
    });
    expect(res.statusCode).toBe(401);
  });
});
