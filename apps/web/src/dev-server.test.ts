// The Vite dev server has no sign-in. Once APP_ORIGINS lets a tailnet name in (`tailscale serve` in front of the
// dev port, ADR 0012), everything it serves is open to that tailnet. By default Vite serves any file of the
// workspace under /@fs/, and the workspace holds DATA_DIR (./data: the database, the outputs, the render URL
// key). This test starts the real dev server from vite.config.ts and asks for files the way a tailnet browser
// would.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { request, type IncomingHttpHeaders } from 'node:http';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type ViteDevServer } from 'vite';

const WEB_ROOT = path.resolve(import.meta.dirname, '..');
const REPO_ROOT = path.resolve(WEB_ROOT, '../..');
const TAILNET = 'notebook.example.ts.net';
// A stand-in for DATA_DIR's database, in the default ./data, which .gitignore covers.
const PROBE_DIR = path.join(REPO_ROOT, 'data', 'dev-server-test');
const PROBE_FILE = path.join(PROBE_DIR, 'artscii.sqlite');

let server: ViteDevServer;
let port: number;
const savedOrigins = process.env.APP_ORIGINS;

/**
 * The /@fs/ URL of an absolute file path, the way Vite writes one: forward slashes, and a drive letter after the
 * slash on Windows (`/@fs/C:/...`). Pasting a Windows path after `/@fs` gives a URL Vite does not read as /@fs/
 * at all; its SPA fallback answers that with index.html and status 200, whatever the file.
 */
function fsUrl(file: string): string {
  const slashed = file.split(path.sep).join('/');
  return `/@fs${slashed.startsWith('/') ? '' : '/'}${slashed}`;
}

function get(
  urlPath: string,
  host: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string; headers: IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, path: urlPath, headers: { host: `${host}:${port}`, ...headers } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

beforeAll(async () => {
  mkdirSync(PROBE_DIR, { recursive: true });
  writeFileSync(PROBE_FILE, 'SECRET-ROW');
  process.env.APP_ORIGINS = `https://${TAILNET},https://.example.ts.net,https://*.ts.net`;
  server = await createServer({
    configFile: path.join(WEB_ROOT, 'vite.config.ts'),
    root: WEB_ROOT,
    logLevel: 'silent',
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  await server.listen();
  const address = server.httpServer?.address();
  if (!address || typeof address === 'string') throw new Error('dev server did not listen');
  port = address.port;
}, 30_000);

afterAll(async () => {
  await server?.close();
  rmSync(PROBE_DIR, { recursive: true, force: true });
  if (savedOrigins === undefined) delete process.env.APP_ORIGINS;
  else process.env.APP_ORIGINS = savedOrigins;
});

describe('Vite dev server behind a tailnet name', () => {
  it('answers the tailnet name from APP_ORIGINS and refuses other names', async () => {
    expect((await get('/', TAILNET)).status).toBe(200);
    expect((await get('/', 'evil.example.com')).status).toBe(403);
  });

  it('takes no wildcard or leading-dot name from APP_ORIGINS', async () => {
    expect((await get('/', 'other.example.ts.net')).status).toBe(403);
    expect((await get('/', 'x.ts.net')).status).toBe(403);
  });

  it('serves no file outside the UI, its shared package and node_modules', async () => {
    for (const file of [PROBE_FILE, path.join(REPO_ROOT, 'package.json')]) {
      const res = await get(fsUrl(file), TAILNET);
      expect(res.status, file).toBe(403);
      // The allow-list refused it, not the host check, whose 403 says "Blocked request".
      expect(res.body).toContain('outside of Vite serving allow list');
      expect(res.body).not.toContain('SECRET-ROW');
    }
  });

  it('gives no other origin access, not even another localhost port', async () => {
    const res = await get('/', 'localhost', { origin: 'http://localhost:9999' });
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('still serves what the UI loads', async () => {
    expect((await get('/src/main.tsx', TAILNET)).status).toBe(200);
    const shared = await get(fsUrl(path.join(REPO_ROOT, 'packages/shared/src/auth.ts')), TAILNET);
    expect(shared.status).toBe(200);
    // The module itself, not the SPA fallback's index.html, which also answers 200.
    expect(shared.body).not.toContain('<!doctype html');
    expect(shared.body).toContain('export');
  });
});
