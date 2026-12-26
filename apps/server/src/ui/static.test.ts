import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.ts';
import { loadUiBundle, resolveUiDir, uiRoutes } from './static.ts';

let dir = '';

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'artscii-ui-'));
  mkdirSync(path.join(dir, 'assets', 'fonts'), { recursive: true });
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>ArtSCII</title>');
  writeFileSync(path.join(dir, 'assets', 'index-abc123.js'), 'console.log(1)');
  writeFileSync(path.join(dir, 'assets', 'index-abc123.css'), 'body{}');
  writeFileSync(path.join(dir, 'assets', 'fonts', 'plex-mono.woff2'), 'wOF2');
  writeFileSync(path.join(dir, 'assets', 'notes.txt'), 'not a build file');
  // Outside assets/: never reachable, whatever the request path says.
  writeFileSync(path.join(dir, 'secret.js'), 'nope');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function app() {
  const a = buildApp();
  uiRoutes(a, loadUiBundle(dir));
  await a.ready();
  return a;
}

const local = { host: '127.0.0.1:8787' };

describe('the built UI on the app port', () => {
  it('serves index.html on / with headers that keep it fresh and unframed', async () => {
    const res = await (await app()).inject({ method: 'GET', url: '/', headers: local });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<title>ArtSCII</title>');
    expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['content-security-policy']).toBe("frame-ancestors 'none'");
  });

  it('serves the hashed assets with their type, cached for good', async () => {
    const a = await app();
    const js = await a.inject({ method: 'GET', url: '/assets/index-abc123.js', headers: local });
    expect(js.statusCode).toBe(200);
    expect(js.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(js.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(js.headers['x-content-type-options']).toBe('nosniff');
    const font = await a.inject({
      method: 'GET',
      url: '/assets/fonts/plex-mono.woff2',
      headers: local,
    });
    expect(font.statusCode).toBe(200);
    expect(font.headers['content-type']).toBe('font/woff2');
  });

  it('serves nothing it did not load at start: no other types, no paths outside assets/', async () => {
    const a = await app();
    for (const url of [
      '/assets/notes.txt',
      '/assets/missing.js',
      '/assets/../secret.js',
      '/assets/%2e%2e/secret.js',
      '/assets/..%2fsecret.js',
      '/assets/fonts/../../secret.js',
    ]) {
      const res = await a.inject({ method: 'GET', url, headers: local });
      expect(res.statusCode, url).not.toBe(200);
      expect(res.body, url).not.toContain('nope');
    }
  });

  it('refuses to start without index.html, and says how to fix it', () => {
    rmSync(path.join(dir, 'index.html'));
    expect(() => loadUiBundle(dir)).toThrow(/npm run build -w @artscii\/web/);
  });

  it('is off in development: ARTSCII_UI_DIR unset means Vite serves the UI', () => {
    expect(resolveUiDir({})).toBeNull();
    expect(resolveUiDir({ ARTSCII_UI_DIR: '/app/apps/web/dist' })).toBe(
      path.resolve('/app/apps/web/dist'),
    );
  });
});
