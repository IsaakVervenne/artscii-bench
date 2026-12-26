import { describe, expect, it } from 'vitest';
import { HEALTH_PATH, isHealth } from '@artscii/shared/health';
import { buildApp } from './app.ts';

describe('buildApp', () => {
  it('answers the health route with the shared Health shape', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'GET', url: HEALTH_PATH });
    expect(res.statusCode).toBe(200);
    expect(isHealth(res.json())).toBe(true);
    await app.close();
  });
});
