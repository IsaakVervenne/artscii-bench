import { afterAll, describe, expect, it } from 'vitest';
import { HEALTH_PATH } from '@artscii/shared/health';
import { STATE_CHANGE_HEADERS } from '@artscii/shared/security';
import { buildApp } from '../app.ts';
import { MISSING_HEADER_MESSAGE } from './state-change.ts';

// The real app with one stand-in state-changing route, registered the way later units add theirs.
const app = buildApp();
app.post('/api/test-change', async () => ({ changed: true }));
app.delete('/api/test-change', async () => ({ changed: true }));
afterAll(() => app.close());

describe('state-change guard', () => {
  it('refuses a POST without the custom header, as a form or a sandboxed page would send it', async () => {
    for (const headers of [
      {},
      { 'content-type': 'application/x-www-form-urlencoded', origin: 'null' },
      { 'x-artscii-request': '0' },
    ]) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/test-change',
        headers,
        payload: 'a=1',
      });
      expect(res.statusCode).toBe(403);
      expect(res.body).toBe(MISSING_HEADER_MESSAGE);
    }
  });

  it('refuses a DELETE without the header too', async () => {
    const res = await app.inject({ method: 'DELETE', url: '/api/test-change' });
    expect(res.statusCode).toBe(403);
  });

  it('lets a POST with the header through', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/test-change',
      headers: { ...STATE_CHANGE_HEADERS },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ changed: true });
  });

  it('leaves GET alone', async () => {
    const res = await app.inject({ method: 'GET', url: HEALTH_PATH });
    expect(res.statusCode).toBe(200);
  });
});
