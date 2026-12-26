import { describe, expect, it } from 'vitest';
import { loadRenderConfig } from './config.ts';
import { parseOrigin } from './headers.ts';

const APP = { host: '127.0.0.1', port: 8787 };

describe('loadRenderConfig', () => {
  it('defaults to loopback port 8788 with the dev UI and app port as frame ancestors', () => {
    const config = loadRenderConfig({}, APP);
    expect(config.host).toBe('127.0.0.1');
    expect(config.port).toBe(8788);
    expect(config.origin).toBe('http://127.0.0.1:8788');
    expect(config.appOrigins).toEqual([
      'http://localhost:5173',
      'http://127.0.0.1:5173',
      'http://localhost:8787',
      'http://127.0.0.1:8787',
    ]);
    expect(config.urlTtlSeconds).toBe(600);
  });

  it('needs RENDER_ORIGIN off loopback', () => {
    expect(() => loadRenderConfig({ RENDER_HOST: '0.0.0.0' }, APP)).toThrow(/RENDER_ORIGIN/);
    const outside = loadRenderConfig(
      { RENDER_HOST: '0.0.0.0', RENDER_ORIGIN: 'https://render.example' },
      APP,
    );
    expect(outside.origin).toBe('https://render.example');
  });

  it('refuses the app port, a frame ancestor that is the render origin, and a bad TTL', () => {
    expect(() => loadRenderConfig({ RENDER_PORT: '8787' }, APP)).toThrow(/own port/);
    expect(() => loadRenderConfig({ APP_ORIGINS: 'http://127.0.0.1:8788' }, APP)).toThrow(
      /never frame another output/,
    );
    expect(() => loadRenderConfig({ RENDER_URL_TTL_SECONDS: '0' }, APP)).toThrow(/TTL/);
  });

  it('caps RENDER_URL_TTL_SECONDS at 15 minutes (ADR 0002)', () => {
    expect(loadRenderConfig({ RENDER_URL_TTL_SECONDS: '900' }, APP).urlTtlSeconds).toBe(900);
    for (const raw of ['901', '3600', '86400']) {
      expect(() => loadRenderConfig({ RENDER_URL_TTL_SECONDS: raw }, APP), raw).toThrow(
        /between 1 and 900/,
      );
    }
  });

  it('parses APP_ORIGINS separated by commas or spaces', () => {
    const config = loadRenderConfig(
      { APP_ORIGINS: 'https://artscii.tail.ts.net, https://192.168.1.5' },
      APP,
    );
    expect(config.appOrigins).toEqual(['https://artscii.tail.ts.net', 'https://192.168.1.5']);
  });
});

describe('loadRenderConfig outside loopback (ADR 0012)', () => {
  const OUTSIDE = { host: '0.0.0.0', port: 8787 };
  const ON = { enabled: true };

  it('needs APP_ORIGINS once HOST is not loopback', () => {
    expect(() =>
      loadRenderConfig({ RENDER_ORIGIN: 'https://artscii-render.tail.ts.net' }, OUTSIDE, ON),
    ).toThrow(/set APP_ORIGINS/);
  });

  it('takes the tailnet and LAN origins as frame ancestors', () => {
    const config = loadRenderConfig(
      {
        RENDER_ORIGIN: 'https://artscii-render.tail.ts.net',
        APP_ORIGINS: 'https://artscii.tail.ts.net,https://192.168.1.20',
      },
      OUTSIDE,
      ON,
    );
    expect(config.appOrigins).toEqual(['https://artscii.tail.ts.net', 'https://192.168.1.20']);
    expect(config.origin).toBe('https://artscii-render.tail.ts.net');
  });

  it('refuses plain http outside loopback while sign-in is on', () => {
    expect(() =>
      loadRenderConfig(
        { RENDER_ORIGIN: 'https://r.tail.ts.net', APP_ORIGINS: 'http://192.168.1.20:5173' },
        OUTSIDE,
        ON,
      ),
    ).toThrow(/must use https/);
    expect(() =>
      loadRenderConfig(
        { RENDER_ORIGIN: 'http://192.168.1.20:8788', APP_ORIGINS: 'https://192.168.1.20' },
        OUTSIDE,
        ON,
      ),
    ).toThrow(/must use https/);
    // Loopback origins stay allowed: browsers treat http://localhost as secure.
    const local = loadRenderConfig({}, APP, ON);
    expect(local.appOrigins).toContain('http://localhost:5173');
  });

  it('never takes a wildcard', () => {
    expect(() =>
      loadRenderConfig(
        { RENDER_ORIGIN: 'https://r.tail.ts.net', APP_ORIGINS: 'https://*.tail.ts.net' },
        OUTSIDE,
        ON,
      ),
    ).toThrow(/not an origin/);
    expect(() =>
      loadRenderConfig({ RENDER_ORIGIN: 'https://r.tail.ts.net', APP_ORIGINS: '*' }, OUTSIDE, ON),
    ).toThrow(/not an origin/);
  });
});

describe('parseOrigin', () => {
  it.each([
    'http://localhost:5173/app',
    'http://localhost:5173; script-src *',
    'https://*.ts.net',
    'javascript:alert(1)',
    'http://user:pw@localhost',
    '*',
  ])('refuses %s', (raw) => {
    expect(() => parseOrigin(raw)).toThrow(/not an origin/);
  });

  it('accepts an origin with or without a trailing slash', () => {
    expect(parseOrigin('http://localhost:5173/')).toBe('http://localhost:5173');
  });
});
