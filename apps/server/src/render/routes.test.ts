import { afterAll, describe, expect, it } from 'vitest';
import { isRenderUrl, renderUrlApiPath } from '@artscii/shared/render';
import { buildApp } from '../app.ts';
import { createFixtureResolver } from './fixtures.ts';
import { registerRenderUrlRoute } from './routes.ts';
import { createSigner } from './signing.ts';

const signer = createSigner(Buffer.alloc(32, 9), 300);
const app = buildApp();
registerRenderUrlRoute(app, {
  signer,
  resolver: createFixtureResolver(),
  renderOrigin: 'http://127.0.0.1:8788',
});
afterAll(() => app.close());

describe('GET /api/render-url/:outputId', () => {
  it('mints a signed URL on the render origin that the signer accepts', async () => {
    const before = Date.now();
    const res = await app.inject({ method: 'GET', url: renderUrlApiPath('fixture-wave') });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body: unknown = res.json();
    expect(isRenderUrl(body)).toBe(true);
    if (!isRenderUrl(body)) return;

    const url = new URL(body.url);
    expect(url.origin).toBe('http://127.0.0.1:8788');
    expect(url.pathname).toBe('/o/fixture-wave/');
    const verdict = signer.verify(
      'fixture-wave',
      url.searchParams.get('exp') ?? undefined,
      url.searchParams.get('sig') ?? undefined,
    );
    expect(verdict).toEqual({ ok: true });
    const expiresIn = Date.parse(body.expiresAt) - before;
    expect(expiresIn).toBeGreaterThan(290_000);
    expect(expiresIn).toBeLessThanOrEqual(301_000);
  });

  it('answers 404 for an unknown or malformed id', async () => {
    for (const id of ['no-such-output', 'a.b']) {
      const res = await app.inject({ method: 'GET', url: renderUrlApiPath(id) });
      expect(res.statusCode, id).toBe(404);
    }
  });
});
