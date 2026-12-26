import { createHmac } from 'node:crypto';
import { statSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { FIXTURE_OUTPUTS } from './fixtures.ts';
import {
  buildRenderApp,
  LINK_INVALID_MESSAGE,
  NOT_FOUND_MESSAGE,
  TOO_LARGE_MESSAGE,
} from './render-app.ts';
import { createMapResolver } from './resolver.ts';
import { SHIM_SCRIPT } from './shim.ts';
import { createSigner } from './signing.ts';

const NOW = Date.UTC(2026, 10, 26, 12, 0, 0);
const APP_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:8787'];
const KEY = Buffer.alloc(32, 9);
const signer = createSigner(KEY, 600);
const app = buildRenderApp({
  signer,
  resolver: createMapResolver({
    wave: FIXTURE_OUTPUTS['fixture-wave'],
    hostile: FIXTURE_OUTPUTS['fixture-hostile'],
    gone: 'does/not/exist.html',
  }),
  appOrigins: APP_ORIGINS,
  now: () => NOW,
});
afterAll(() => app.close());

const signed = (id: string, now = NOW) => signer.sign(id, now).path;

// One entry per directive of ADR 0002, so a dropped or widened directive fails on its own line.
const EXPECTED_CSP_DIRECTIVES = [
  'sandbox allow-scripts allow-pointer-lock',
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'media-src data: blob:',
  'font-src data: blob:',
  'worker-src data: blob:',
  "connect-src 'none'",
  "frame-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  'frame-ancestors http://localhost:5173 http://127.0.0.1:8787',
];

function expectRenderHeaders(headers: Record<string, unknown>): void {
  const csp = String(headers['content-security-policy']);
  expect(csp.split('; ')).toEqual(EXPECTED_CSP_DIRECTIVES);
  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['x-dns-prefetch-control']).toBe('off');
  expect(headers['referrer-policy']).toBe('no-referrer');
  expect(headers['cross-origin-resource-policy']).toBe('same-site');
  expect(headers['permissions-policy']).toBe(
    'camera=(), microphone=(), geolocation=(), display-capture=()',
  );
  expect(headers['cache-control']).toBe('no-store');
  expect(headers['set-cookie']).toBeUndefined();
}

describe('render listener', () => {
  it('serves a signed output as HTML with the shim and every security header', async () => {
    const res = await app.inject({ method: 'GET', url: signed('wave') });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(res.body.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(res.body).toContain(`<head>${SHIM_SCRIPT}`);
    expectRenderHeaders(res.headers);
  });

  it('strips meta refresh from the served page', async () => {
    const res = await app.inject({ method: 'GET', url: signed('hostile') });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toMatch(/<meta[^>]*http-equiv="refresh"/i);
  });

  it('answers an expired link with 403 and the reload text of ADR 0002', async () => {
    const res = await app.inject({ method: 'GET', url: signed('wave', NOW - 601_000) });
    expect(res.statusCode).toBe(403);
    expect(res.body).toBe(LINK_INVALID_MESSAGE);
    expect(res.body).toBe('This render link has expired. Reload the page to get a new one.');
    expectRenderHeaders(res.headers);
  });

  it('answers a bad or missing signature with the same 403, before looking the output up', async () => {
    const path = signed('wave');
    for (const url of [
      path.replace(/sig=.{4}/, 'sig=AAAA'),
      path.replace(/&sig=.*/, ''),
      '/o/wave/',
      '/o/unknown-id/?exp=9999999999&sig=' + 'A'.repeat(43),
    ]) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(403);
      expect(res.body).toBe(LINK_INVALID_MESSAGE);
    }
  });

  it('refuses a correctly signed link whose exp lies beyond the lifetime, with the same 403', async () => {
    for (const ahead of [601, 15 * 60 + 1, 365 * 86_400]) {
      const exp = NOW / 1000 + ahead;
      const sig = createHmac('sha256', KEY).update(`v1:wave:${exp}`).digest('base64url');
      const res = await app.inject({ method: 'GET', url: `/o/wave/?exp=${exp}&sig=${sig}` });
      expect(res.statusCode, `${ahead}`).toBe(403);
      expect(res.body).toBe(LINK_INVALID_MESSAGE);
      expectRenderHeaders(res.headers);
    }
  });

  it('answers 404 with the headers for a signed id that does not resolve and for any other path', async () => {
    for (const url of [signed('nobody'), '/', '/o/wave', '/favicon.ico', '/api/health']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(404);
      expect(res.body).toBe(NOT_FOUND_MESSAGE);
      expectRenderHeaders(res.headers);
    }
  });

  it('turns a resolver path that cannot be read into a 500 without details', async () => {
    const res = await app.inject({ method: 'GET', url: signed('gone') });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toMatch(/exist\.html|ENOENT/);
    expectRenderHeaders(res.headers);
  });

  it('ignores cookies and sets none', async () => {
    const res = await app.inject({
      method: 'GET',
      url: signed('wave'),
      headers: { cookie: 'artscii_session=secret' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(res.body).not.toContain('artscii_session');
  });

  it('answers only GET and HEAD', async () => {
    const head = await app.inject({ method: 'HEAD', url: signed('wave') });
    expect(head.statusCode).toBe(200);
    const post = await app.inject({ method: 'POST', url: signed('wave') });
    expect(post.statusCode).toBe(404);
    expectRenderHeaders(post.headers);
  });
});

describe('render listener size cap', () => {
  const size = statSync(FIXTURE_OUTPUTS['fixture-wave']).size;
  const capped = (maxOutputBytes: number) =>
    buildRenderApp({
      signer,
      resolver: createMapResolver({ wave: FIXTURE_OUTPUTS['fixture-wave'] }),
      appOrigins: APP_ORIGINS,
      maxOutputBytes,
      now: () => NOW,
    });

  it('serves a file of exactly the cap and refuses one byte more with 413 and the headers', async () => {
    const atCap = capped(size);
    const below = capped(size - 1);
    try {
      expect((await atCap.inject({ method: 'GET', url: signed('wave') })).statusCode).toBe(200);
      const res = await below.inject({ method: 'GET', url: signed('wave') });
      expect(res.statusCode).toBe(413);
      expect(res.body).toBe(TOO_LARGE_MESSAGE);
      expectRenderHeaders(res.headers);
    } finally {
      await Promise.all([atCap.close(), below.close()]);
    }
  });
});

describe('render listener: scoring handle URLs (ADR 0008)', () => {
  const HANDLE = 'AbCdEfGhIjKlMnOpQrSt_-';
  const OTHER = 'ZZZZEfGhIjKlMnOpQrSt_-';
  const handleApp = buildRenderApp({
    signer,
    resolver: createMapResolver({ wave: FIXTURE_OUTPUTS['fixture-wave'] }),
    // Only HANDLE under seed `s1` points at an output, as the server's handles would.
    handles: {
      resolve: (seed, handle) => (seed === 's1' && handle === HANDLE ? 'wave' : undefined),
    },
    appOrigins: APP_ORIGINS,
    now: () => NOW,
  });
  afterAll(() => handleApp.close());
  const signedHandle = (seed: string, handle: string, now = NOW) =>
    signer.signHandle(seed, handle, now).path;

  it('serves the output behind a signed handle with the shim and every header', async () => {
    const res = await handleApp.inject({ method: 'GET', url: signedHandle('s1', HANDLE) });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain(`<head>${SHIM_SCRIPT}`);
    expectRenderHeaders(res.headers);
  });

  it('refuses an expired, unsigned, re-seeded or v1-signed handle URL with the 403', async () => {
    const good = signedHandle('s1', HANDLE);
    for (const url of [
      signedHandle('s1', HANDLE, NOW - 601_000),
      good.replace(/&sig=.*/, ''),
      good.replace(/sig=.{4}/, 'sig=AAAA'),
      good.replace('seed=s1', 'seed=s2'),
      `/o/${HANDLE}/?seed=s1`,
      // A v1 signature for the handle, with a seed added, is not a v2 signature.
      `${signer.sign(HANDLE, NOW).path}&seed=s1`,
    ]) {
      const res = await handleApp.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(403);
      expect(res.body).toBe(LINK_INVALID_MESSAGE);
      expectRenderHeaders(res.headers);
    }
  });

  it('answers 404 for a signed handle that does not resolve, or a listener without handles', async () => {
    for (const url of [signedHandle('s2', HANDLE), signedHandle('s1', OTHER)]) {
      const res = await handleApp.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(404);
      expect(res.body).toBe(NOT_FOUND_MESSAGE);
      expectRenderHeaders(res.headers);
    }
    const res = await app.inject({ method: 'GET', url: signedHandle('s1', HANDLE) });
    expect(res.statusCode).toBe(404);
  });

  it('still serves plain output-id URLs', async () => {
    const res = await handleApp.inject({ method: 'GET', url: signed('wave') });
    expect(res.statusCode).toBe(200);
  });
});
