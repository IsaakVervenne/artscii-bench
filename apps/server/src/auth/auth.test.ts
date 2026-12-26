import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AUTH_SESSION_PATH,
  AUTH_SIGN_IN_PATH,
  AUTH_SIGN_OUT_PATH,
  AUTH_TOKENS_PATH,
  hostTokensRevokePath,
  tokenRevokePath,
  type AuthSession,
  type TokenCreated,
  type TokenView,
} from '@artscii/shared/auth';
import { RUNS_PATH } from '@artscii/shared/runs';
import { STATE_CHANGE_HEADERS } from '@artscii/shared/security';
import { isLoopbackHost, loadAuthConfig } from './config.ts';
import { readCookie } from './cookies.ts';
import { parseToken, secretMatches, sha256Hex } from './secrets.ts';
import { SESSION_TTL_MS } from './store.ts';
import { RENDER_ORIGIN, buildFullApp, makeToken, signIn, type FullApp } from './test-helpers.ts';

let full: FullApp | undefined;

afterEach(async () => {
  await full?.cleanup();
  full = undefined;
});

const post = (app: FullApp['app'], url: string, payload: unknown, headers = {}) =>
  app.inject({
    method: 'POST',
    url,
    headers: { ...STATE_CHANGE_HEADERS, ...headers },
    payload: payload as object,
  });

describe('when sign-in is on', () => {
  it.each([
    ['127.0.0.1', false],
    ['127.0.0.53', false],
    ['localhost', false],
    ['::1', false],
    ['[::1]', false],
    ['0.0.0.0', true],
    ['::', true],
    ['100.101.102.103', true],
    ['192.168.1.20', true],
    ['artscii.tail.ts.net', true],
  ])('HOST=%s gives sign-in %s', (host, on) => {
    expect(isLoopbackHost(host)).toBe(!on);
    const config = loadAuthConfig({}, host);
    expect(config.enabled).toBe(on);
    expect(config.secureCookie).toBe(on);
    expect(config.cookieName).toBe(on ? '__Host-artscii_session' : 'artscii_session');
  });

  it('turns on with ARTSCII_AUTH=on and cannot be turned off', () => {
    expect(loadAuthConfig({ ARTSCII_AUTH: 'on' }, '127.0.0.1')).toMatchObject({
      enabled: true,
      secureCookie: false,
    });
    for (const value of ['off', '0', 'false', 'no']) {
      expect(() => loadAuthConfig({ ARTSCII_AUTH: value }, '0.0.0.0'), value).toThrow(
        /cannot be switched off/,
      );
      expect(() => loadAuthConfig({ ARTSCII_AUTH: value }, '127.0.0.1'), value).toThrow();
    }
  });
});

describe('tokens', () => {
  it('stores only a SHA-256 of the secret, and finds the token by its id', () => {
    full = buildFullApp();
    const secret = makeToken(full.store, { kind: 'ui', label: 'phone' });
    const parsed = parseToken(secret)!;
    expect(parsed).not.toBeNull();
    const rows = full.db.prepare('SELECT * FROM auth_token').all() as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: parsed.id, secret_sha256: sha256Hex(parsed.secret) });
    // Neither the token nor its secret part is anywhere in the database.
    const dump = JSON.stringify(full.db.prepare('SELECT * FROM auth_token').all());
    expect(dump).not.toContain(parsed.secret);
    expect(dump).not.toContain(secret);
    expect(secretMatches(parsed.secret, rows[0]!.secret_sha256 as string)).toBe(true);
    expect(secretMatches(`${parsed.secret.slice(0, -1)}x`, rows[0]!.secret_sha256 as string)).toBe(
      false,
    );
  });

  it('verifies a token only for its own kind, and not once revoked', () => {
    full = buildFullApp();
    const { store } = full;
    const runner = makeToken(store, { kind: 'runner', label: 'r', hostId: 'studio' });
    expect(store.verifyToken(runner, 'runner')).toMatchObject({ hostId: 'studio' });
    expect(store.verifyToken(runner, 'ui')).toBeNull();
    expect(store.verifyToken(runner, 'capture')).toBeNull();
    const id = parseToken(runner)!.id;
    expect(store.verifyToken(`artscii_${id}_${'A'.repeat(43)}`, 'runner')).toBeNull();
    expect(store.revokeToken(id)).toBe(true);
    expect(store.verifyToken(runner, 'runner')).toBeNull();
    expect(store.revokeToken(id)).toBe(false);
  });

  it('refuses a runner token for the manual host', () => {
    full = buildFullApp();
    const result = full.store.createToken({ kind: 'runner', label: 'x', hostId: 'manual' });
    expect(result).toMatchObject({ ok: false });
  });
});

describe('sign-in', () => {
  it('sets a host-only HttpOnly Secure SameSite=Strict cookie outside loopback', async () => {
    full = buildFullApp({ host: '0.0.0.0' });
    const token = makeToken(full.store, { kind: 'ui', label: 'phone' });
    const res = await post(full.app, AUTH_SIGN_IN_PATH, { token });
    expect(res.statusCode).toBe(200);
    expect(res.json<AuthSession>()).toEqual({
      required: true,
      signedIn: true,
      renderOrigin: RENDER_ORIGIN,
    });
    expect(res.headers['cache-control']).toBe('no-store');
    const cookie = String(res.headers['set-cookie']);
    const attributes = cookie.split('; ').slice(1);
    expect(cookie.startsWith('__Host-artscii_session=')).toBe(true);
    expect(attributes).toEqual(
      expect.arrayContaining([
        'Path=/',
        'HttpOnly',
        'SameSite=Strict',
        'Secure',
        `Max-Age=${SESSION_TTL_MS / 1000}`,
      ]),
    );
    // Host-only: a Domain attribute would hand the cookie to the render host as well.
    expect(cookie).not.toMatch(/domain=/i);
    // The cookie is a session, not the token, and the token is nowhere in the answer.
    expect(cookie).not.toContain(token);
    expect(res.body).not.toContain(token);
  });

  it('drops Secure on a loopback listener with ARTSCII_AUTH=on, where browsers allow plain http', async () => {
    full = buildFullApp({ host: '127.0.0.1', env: { ARTSCII_AUTH: 'on' } });
    const token = makeToken(full.store, { kind: 'ui', label: 'laptop' });
    const res = await post(full.app, AUTH_SIGN_IN_PATH, { token });
    const cookie = String(res.headers['set-cookie']);
    expect(cookie.startsWith('artscii_session=')).toBe(true);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).not.toContain('Secure');
  });

  it('refuses a runner, capture, revoked or made-up token', async () => {
    full = buildFullApp();
    const { store, app } = full;
    const revoked = makeToken(store, { kind: 'ui', label: 'old' });
    store.revokeToken(parseToken(revoked)!.id);
    for (const token of [
      makeToken(store, { kind: 'runner', label: 'r', hostId: 'studio' }),
      makeToken(store, { kind: 'capture', label: 'c' }),
      revoked,
      'artscii_01KAAAAAAAAAAAAAAAAAAAAAAA_' + 'a'.repeat(43),
      'hunter2',
    ]) {
      const res = await post(app, AUTH_SIGN_IN_PATH, { token });
      expect(res.statusCode, token).toBe(401);
      expect(res.headers['set-cookie']).toBeUndefined();
    }
  });

  it('answers 409 on a loopback listener, where there is nothing to sign in to', async () => {
    full = buildFullApp({ host: '127.0.0.1' });
    const res = await post(full.app, AUTH_SIGN_IN_PATH, { token: 'x' });
    expect(res.statusCode).toBe(409);
    const session = await full.app.inject({ method: 'GET', url: AUTH_SESSION_PATH });
    expect(session.json<AuthSession>()).toEqual({
      required: false,
      signedIn: false,
      renderOrigin: RENDER_ORIGIN,
    });
  });

  it('opens the API with the session, and closes it on sign-out', async () => {
    full = buildFullApp();
    const { app, store } = full;
    const session = await app.inject({ method: 'GET', url: AUTH_SESSION_PATH });
    expect(session.json<AuthSession>()).toEqual({
      required: true,
      signedIn: false,
      renderOrigin: null,
    });

    const cookie = await signIn(app, makeToken(store, { kind: 'ui', label: 'phone' }));
    const runs = await app.inject({ method: 'GET', url: RUNS_PATH, headers: { cookie } });
    expect(runs.statusCode).toBe(200);
    const now = await app.inject({ method: 'GET', url: AUTH_SESSION_PATH, headers: { cookie } });
    expect(now.json<AuthSession>().signedIn).toBe(true);

    const out = await post(app, AUTH_SIGN_OUT_PATH, undefined, { cookie });
    expect(out.statusCode).toBe(200);
    expect(String(out.headers['set-cookie'])).toMatch(/^__Host-artscii_session=; .*Max-Age=0/);
    const after = await app.inject({ method: 'GET', url: RUNS_PATH, headers: { cookie } });
    expect(after.statusCode).toBe(401);
  });

  it('ends the sessions of a revoked UI token on their next request', async () => {
    full = buildFullApp();
    const { app, store } = full;
    const token = makeToken(store, { kind: 'ui', label: 'phone' });
    const cookie = await signIn(app, token);
    store.revokeToken(parseToken(token)!.id);
    const res = await app.inject({ method: 'GET', url: RUNS_PATH, headers: { cookie } });
    expect(res.statusCode).toBe(401);
    expect(full.db.prepare('SELECT COUNT(*) AS n FROM auth_session').get()).toEqual({ n: 0 });
  });

  it('ends a session after 30 days', async () => {
    let clock = Date.parse('2026-11-28T10:00:00.000Z');
    full = buildFullApp({ now: () => new Date(clock) });
    const cookie = await signIn(full.app, makeToken(full.store, { kind: 'ui', label: 'phone' }));
    clock += SESSION_TTL_MS - 1000;
    expect(
      (await full.app.inject({ method: 'GET', url: RUNS_PATH, headers: { cookie } })).statusCode,
    ).toBe(200);
    clock += 2000;
    expect(
      (await full.app.inject({ method: 'GET', url: RUNS_PATH, headers: { cookie } })).statusCode,
    ).toBe(401);
  });

  it('stores only a hash of the session secret', async () => {
    full = buildFullApp();
    const cookie = await signIn(full.app, makeToken(full.store, { kind: 'ui', label: 'phone' }));
    const value = readCookie(cookie, '__Host-artscii_session')!;
    const [id, secret] = value.split('.');
    const rows = full.db.prepare('SELECT * FROM auth_session').all();
    expect(rows).toEqual([expect.objectContaining({ id, secret_sha256: sha256Hex(secret!) })]);
    expect(JSON.stringify(rows)).not.toContain(secret);
  });
});

describe('token routes', () => {
  it('show a secret once, list tokens without it, and revoke one token or a whole host', async () => {
    full = buildFullApp();
    const { app, store } = full;
    const cookie = await signIn(app, makeToken(store, { kind: 'ui', label: 'phone' }));
    const created = await post(
      app,
      AUTH_TOKENS_PATH,
      { kind: 'runner', label: 'studio runner', hostId: 'studio' },
      { cookie },
    );
    expect(created.statusCode).toBe(201);
    expect(created.headers['cache-control']).toBe('no-store');
    const { token, secret } = created.json<TokenCreated>();
    expect(token).toMatchObject({ kind: 'runner', hostId: 'studio', revokedAt: null });
    await post(
      app,
      AUTH_TOKENS_PATH,
      { kind: 'runner', label: 'second', hostId: 'studio' },
      { cookie },
    );
    await post(
      app,
      AUTH_TOKENS_PATH,
      { kind: 'runner', label: 'other', hostId: 'notebook' },
      { cookie },
    );

    const list = await app.inject({ method: 'GET', url: AUTH_TOKENS_PATH, headers: { cookie } });
    const views = list.json<TokenView[]>();
    expect(views).toHaveLength(4);
    expect(list.body).not.toContain(parseToken(secret)!.secret);
    expect(list.body).not.toContain('secret_sha256');
    expect(list.body).not.toContain(sha256Hex(parseToken(secret)!.secret));

    const host = await post(app, hostTokensRevokePath('studio'), undefined, { cookie });
    expect(host.json()).toEqual({ revoked: 2 });
    expect(store.verifyToken(secret, 'runner')).toBeNull();
    const notebook = views.find((v) => v.hostId === 'notebook')!;
    expect(store.listTokens().find((v) => v.id === notebook.id)?.revokedAt).toBeNull();

    const one = await post(app, tokenRevokePath(notebook.id), undefined, { cookie });
    expect(one.json()).toEqual({ revoked: 1 });
    const again = await post(app, tokenRevokePath(notebook.id), undefined, { cookie });
    expect(again.statusCode).toBe(404);
  });

  it('refuse a bad request with what to fix', async () => {
    full = buildFullApp({ host: '127.0.0.1' });
    for (const body of [
      { kind: 'runner', label: 'x' },
      { kind: 'runner', label: 'x', hostId: 'Not A Host' },
      { kind: 'admin', label: 'x' },
      { kind: 'ui', label: '' },
    ]) {
      const res = await post(full.app, AUTH_TOKENS_PATH, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
  });
});

describe('logs', () => {
  it('never carry a token, a session secret or a cookie', async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _enc, done) {
        lines.push(chunk.toString('utf8'));
        done();
      },
    });
    full = buildFullApp({ logger: { level: 'trace', stream } });
    const { app, store } = full;
    const ui = makeToken(store, { kind: 'ui', label: 'phone' });
    const cookie = await signIn(app, ui);
    const created = await post(app, AUTH_TOKENS_PATH, { kind: 'capture', label: 'c' }, { cookie });
    const capture = created.json<TokenCreated>().secret;
    await app.inject({
      method: 'POST',
      url: '/api/capture-jobs/claim',
      headers: { ...STATE_CHANGE_HEADERS, authorization: `Bearer ${capture}` },
      payload: { workerId: 'w1' },
    });
    await post(app, AUTH_SIGN_IN_PATH, { token: ui.replace(/.$/, 'x') });
    const log = lines.join('');
    expect(log).toContain('token created');
    for (const secret of [ui, capture, cookie, cookie.split('=')[1]!]) {
      expect(log).not.toContain(secret);
      expect(log).not.toContain(parseToken(secret)?.secret ?? secret.split('.')[1] ?? secret);
    }
  });
});
