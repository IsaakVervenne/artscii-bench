// The render listener (ADR 0012) stays outside sign-in. On the LAN the app and the render origin differ
// only by port, so the browser sends the app's session cookie there too; the listener must ignore it, set
// none, and answer the UI's probe without giving anything away.
import { afterAll, describe, expect, it } from 'vitest';
import { RENDER_PROBE_PATH } from '@artscii/shared/auth';
import { FIXTURE_OUTPUTS } from './fixtures.ts';
import { buildRenderApp, LINK_INVALID_MESSAGE } from './render-app.ts';
import { createMapResolver } from './resolver.ts';
import { createSigner } from './signing.ts';

const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);
const signer = createSigner(Buffer.alloc(32, 3), 600);
const app = buildRenderApp({
  signer,
  resolver: createMapResolver({ wave: FIXTURE_OUTPUTS['fixture-wave'] }),
  appOrigins: ['https://artscii.tail.ts.net', 'https://192.168.1.20'],
  now: () => NOW,
});
afterAll(() => app.close());

const SESSION = '__Host-artscii_session=01KAAAAAAAAAAAAAAAAAAAAAAA.' + 'a'.repeat(43);

describe('render listener and sign-in', () => {
  it('answers the probe with an empty 204 that any page may load, under the usual headers', async () => {
    const res = await app.inject({ method: 'GET', url: RENDER_PROBE_PATH });
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(res.headers['cross-origin-resource-policy']).toBe('cross-origin');
    expect(String(res.headers['content-security-policy'])).toContain(
      'frame-ancestors https://artscii.tail.ts.net https://192.168.1.20',
    );
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('keeps same-site CORP on everything but the probe', async () => {
    const res = await app.inject({ method: 'GET', url: signer.sign('wave', NOW).path });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cross-origin-resource-policy']).toBe('same-site');
  });

  it('treats a request with the app session cookie exactly like one without', async () => {
    for (const url of [
      '/o/wave/',
      '/o/wave/?exp=1&sig=x',
      '/api/runs',
      '/',
      signer.sign('wave', NOW).path,
    ]) {
      const without = await app.inject({ method: 'GET', url });
      const withCookie = await app.inject({ method: 'GET', url, headers: { cookie: SESSION } });
      expect(withCookie.statusCode, url).toBe(without.statusCode);
      expect(withCookie.body, url).toBe(without.body);
      expect(withCookie.headers['set-cookie'], url).toBeUndefined();
    }
    const unsigned = await app.inject({
      method: 'GET',
      url: '/o/wave/',
      headers: { cookie: SESSION },
    });
    expect(unsigned.statusCode).toBe(403);
    expect(unsigned.body).toBe(LINK_INVALID_MESSAGE);
  });

  it('serves no API, so a bearer token opens nothing here either', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/auth/tokens',
      headers: { authorization: `Bearer artscii_01KAAAAAAAAAAAAAAAAAAAAAAA_${'a'.repeat(43)}` },
    });
    expect(res.statusCode).toBe(404);
  });
});
