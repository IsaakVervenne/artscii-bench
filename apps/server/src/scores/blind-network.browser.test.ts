// Drives the real scoring page in Chromium and records every request and response, to prove that scoring
// mode sends no output id, no ULID and no time-ordered value over the network or into the DOM (ADR 0008).
// The UI is built with the web workspace's own Vite and served from one origin that forwards /api to the
// API in process; the render listener runs on another host, as in development. Needs Playwright's Chromium
// (`npx playwright-core install chromium-headless-shell` once per machine).
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BROWSER_CLOSE_HOOK_MS, closeBrowser } from '@artscii/capture/harness/close-browser';
import { MANUAL_RUNS_PATH, type ManualRunResponse } from '@artscii/shared/runs';
import { STATE_CHANGE_HEADERS } from '@artscii/shared/security';
import { buildApp } from '../app.ts';
import { LOCAL_AUTH } from '../auth/guard.ts';
import { authRoutes } from '../auth/routes.ts';
import { REPO_ROOT } from '../config.ts';
import { openMemoryDatabase, type Db } from '../db/database.ts';
import { runMigrations } from '../db/migrate.ts';
import { createStoredOutputResolver } from '../outputs/resolver.ts';
import { importPrompts } from '../prompts/import.ts';
import { promptRoutes } from '../prompts/routes.ts';
import { buildRenderApp } from '../render/render-app.ts';
import { FIXTURE_OUTPUTS } from '../render/fixtures.ts';
import { registerRenderUrlRoute } from '../render/routes.ts';
import { createSigner } from '../render/signing.ts';
import { composeFromRow, findPromptVersion } from '../runs/prompt-version.ts';
import { runRoutes } from '../runs/routes.ts';
import { createScoringHandles, deriveHandleKey } from './handles.ts';
import { importRubrics } from './import.ts';
import { scoreRoutes } from './routes.ts';

const WEB_ROOT = path.join(REPO_ROOT, 'apps', 'web');
const SCREENSHOT_DIR = path.join(REPO_ROOT, 'test-results', 'scoring');
const SEED = 'netcheck1';

/** A ULID as the `ulid` package writes it: 26 Crockford base32 characters, the first ten the time. */
const ULID = /[0-7][0-9A-HJKMNP-TV-Z]{25}/;
/** An ISO 8601 timestamp, as `created_at` and `updated_at` are stored. */
const ISO_TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
/**
 * The two times scoring mode may carry (ADR 0008): a rubric's or prompt's `releasedAt`, the same for every
 * output, and a render URL's `expiresAt`, which is the request's own clock plus the lifetime.
 */
const ALLOWED_TIMES = /"(?:releasedAt|expiresAt)":"[^"]*"/g;

interface Exchange {
  /** Where the text came from, for the failure message. */
  where: string;
  text: string;
  /** API and render responses are ours: any ULID or timestamp there is a leak. Built JS is not. */
  ours: boolean;
}

/**
 * Every leak in the recorded traffic: a known output id or stored time anywhere, and in our own text any
 * ULID or any timestamp other than the allowed ones.
 */
function findLeaks(exchanges: readonly Exchange[], known: readonly string[]): string[] {
  const leaks: string[] = [];
  for (const { where, text, ours } of exchanges) {
    for (const value of known) if (text.includes(value)) leaks.push(`${where}: ${value}`);
    if (!ours) continue;
    const ulid = ULID.exec(text);
    if (ulid) leaks.push(`${where}: ULID ${ulid[0]}`);
    const time = ISO_TIME.exec(text.replace(ALLOWED_TIMES, ''));
    if (time) leaks.push(`${where}: timestamp ${time[0]}`);
  }
  return leaks;
}

/** Every output and run id and every time stored for runs, outputs and scores. */
function storedSecrets(db: Db): string[] {
  const values = new Set<string>();
  for (const table of ['run', 'output', 'score']) {
    for (const row of db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[]) {
      for (const [column, value] of Object.entries(row)) {
        if (typeof value !== 'string') continue;
        if (column === 'id' || column.endsWith('_id') || ISO_TIME.test(value)) values.add(value);
      }
    }
  }
  // Fixed ids such as the human judge and short codes are not secrets and would match ordinary text.
  return [...values].filter((v) => v.length >= 20);
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

/**
 * Serves the built UI and forwards /api to the API app, like the Vite proxy does in development. The API is
 * looked up per request: it is built after this origin is listening, because the render listener needs the
 * app origin for frame-ancestors and the API needs the render origin.
 */
function startAppOrigin(dist: string, getApi: () => FastifyInstance): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://app.test');
    if (url.pathname.startsWith('/api/')) {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const headers: Record<string, string> = {};
        for (const name of ['content-type', 'x-artscii-request']) {
          const value = req.headers[name];
          if (typeof value === 'string') headers[name] = value;
        }
        const body = Buffer.concat(chunks);
        void getApi()
          .inject({
            method: req.method as 'GET',
            url: req.url ?? '/',
            headers,
            ...(body.length > 0 ? { payload: body } : {}),
          })
          .then((out) => {
            const pass: Record<string, string> = {};
            for (const name of ['content-type', 'cache-control']) {
              const value = out.headers[name];
              if (typeof value === 'string') pass[name] = value;
            }
            res.writeHead(out.statusCode, pass);
            res.end(out.rawPayload);
          });
      });
      return;
    }
    const file = path.join(dist, url.pathname === '/' ? 'index.html' : url.pathname);
    if (!file.startsWith(dist)) {
      res.writeHead(404).end();
      return;
    }
    readFile(file).then(
      (data) => {
        res.writeHead(200, {
          'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream',
        });
        res.end(data);
      },
      () => res.writeHead(404).end(),
    );
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function until(check: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`gave up after ${ms} ms`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Only the part of Vite this test calls, so the server package needs no Vite types. */
interface ViteBuild {
  build(config: Record<string, unknown>): Promise<unknown>;
}

describe('scoring mode on the network', () => {
  const key = Buffer.alloc(32, 5);
  const signer = createSigner(key, 600);
  let dataDir: string;
  let dist: string;
  let db: Db;
  let api: FastifyInstance;
  let renderApp: ReturnType<typeof buildRenderApp>;
  let appServer: http.Server;
  let browser: Browser;
  let appOrigin: string;
  let renderOrigin: string;
  const outputIds: string[] = [];

  beforeAll(async () => {
    dataDir = mkdtempSync(path.join(os.tmpdir(), 'artscii-blind-net-'));
    dist = mkdtempSync(path.join(os.tmpdir(), 'artscii-blind-web-'));

    // The web workspace's own Vite and config, so the page under test is the page that ships.
    const requireFromWeb = createRequire(path.join(WEB_ROOT, 'package.json'));
    const vite = (await import(pathToFileURL(requireFromWeb.resolve('vite')).href)) as ViteBuild;
    await vite.build({
      root: WEB_ROOT,
      configFile: path.join(WEB_ROOT, 'vite.config.ts'),
      logLevel: 'warn',
      build: { outDir: dist, emptyOutDir: true },
    });

    db = openMemoryDatabase();
    runMigrations(db);
    importPrompts(db);
    importRubrics(db);
    const handles = createScoringHandles(db, deriveHandleKey(key));

    appServer = await startAppOrigin(dist, () => api);
    const { port } = appServer.address() as AddressInfo;
    // localhost for the app, 127.0.0.1 for the render origin: two hosts, as in development (ADR 0002).
    appOrigin = `http://localhost:${port}`;
    renderApp = buildRenderApp({
      signer,
      resolver: createStoredOutputResolver(db, dataDir),
      handles,
      appOrigins: [appOrigin],
    });
    renderOrigin = await renderApp.listen({ host: '127.0.0.1', port: 0 });

    api = buildApp();
    // The app asks for the session on load and then probes the render origin; both are recorded below.
    authRoutes(api, { auth: LOCAL_AUTH, renderOrigin });
    promptRoutes(api, { db });
    runRoutes(api, { db, dataDir, maxOutputBytes: 1024 * 1024 });
    scoreRoutes(api, { db, handles, signer, renderOrigin });
    registerRenderUrlRoute(api, {
      signer,
      resolver: createStoredOutputResolver(db, dataDir),
      renderOrigin,
    });

    const wave = readFileSync(FIXTURE_OUTPUTS['fixture-wave'], 'utf8');
    for (const [slug, model] of [
      ['tulip-bloom', 'model-a'],
      ['tulip-bloom', 'model-b'],
      ['tulip-bloom', 'model-c'],
    ] as const) {
      const row = findPromptVersion(db, slug, 1)!;
      const flags = { mode: 'one-shot' as const, webAllowed: false, subagentsAllowed: false };
      const res = await api.inject({
        method: 'POST',
        url: MANUAL_RUNS_PATH,
        headers: STATE_CHANGE_HEADERS,
        payload: {
          slug,
          version: 1,
          ...flags,
          composedSha256: composeFromRow(row, flags).sha256,
          model,
          family: 'other',
          answer: wave,
          collectedVia: 'paste',
        },
      });
      const run = res.json<ManualRunResponse>();
      if (run.status !== 'done') throw new Error('setup run failed');
      outputIds.push(run.outputId);
    }

    try {
      browser = await chromium.launch();
    } catch (error) {
      throw new Error(
        'Playwright Chromium is missing. Run `npx playwright-core install chromium-headless-shell` once, ' +
          `then npm test again.\n${String(error)}`,
        { cause: error },
      );
    }
    mkdirSync(SCREENSHOT_DIR, { recursive: true });
  }, 120_000);

  afterAll(async () => {
    await closeBrowser(browser);
    appServer?.close();
    await renderApp?.close();
    await api?.close();
    db?.close();
    for (const dir of [dataDir, dist]) if (dir) rmSync(dir, { recursive: true, force: true });
  }, BROWSER_CLOSE_HOOK_MS);

  it('finds an output id, a ULID and a timestamp when they are there', () => {
    const id = outputIds[0]!;
    expect(findLeaks([{ where: 'js', text: `x${id}x`, ours: false }], [id])).toHaveLength(1);
    expect(
      findLeaks(
        [{ where: 'api', text: '{"expiresAt":"2026-11-26T12:00:00.000Z"}', ours: true }],
        [],
      ),
    ).toEqual([]);
    expect(
      findLeaks([{ where: 'api', text: '{"id":"01KB2X7Y8Z9ABCDEFGHJKMNPQR"}', ours: true }], []),
    ).toHaveLength(1);
    expect(
      findLeaks([{ where: 'api', text: '"2026-11-26T12:00:00.000Z"', ours: true }], []),
    ).toHaveLength(1);
    expect(
      findLeaks([{ where: 'js', text: '0123456789ABCDEFGHJKMNPQRSTVWXYZ', ours: false }], []),
    ).toEqual([]);
  });

  it('sends no output id, ULID or timestamp while scoring and saving', async () => {
    const exchanges: Exchange[] = [];
    const pending: Promise<void>[] = [];
    let renderLoads = 0;
    const isOurs = (url: string) =>
      url.startsWith(renderOrigin) || new URL(url).pathname.startsWith('/api/');

    const page: Page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.on('request', (req) => {
      const ours = isOurs(req.url());
      exchanges.push({ where: `${req.method()} ${req.url()}`, text: req.url(), ours: true });
      const body = req.postData();
      if (body) exchanges.push({ where: `body of ${req.method()} ${req.url()}`, text: body, ours });
    });
    page.on('response', (res) => {
      const where = `response to ${res.request().method()} ${res.url()}`;
      const ours = isOurs(res.url());
      if (res.url().startsWith(`${renderOrigin}/o/`) && res.status() === 200) renderLoads += 1;
      exchanges.push({ where: `headers of ${where}`, text: JSON.stringify(res.headers()), ours });
      pending.push(
        res.body().then(
          (body) => void exchanges.push({ where, text: body.toString('utf8'), ours }),
          () => undefined, // a redirect or an aborted request has no body
        ),
      );
    });

    try {
      await page.goto(`${appOrigin}/#/scoring/${SEED}`);
      const frameOf = (n: number) => until(() => renderLoads >= n, 20_000);
      await frameOf(1);
      await page.waitForSelector('text=Output 1 of 3');

      // Score the first output through its handle, then let the page move on to the next one.
      for (const group of await page.locator('[role=radiogroup]').all()) {
        await group.locator('input[value="4"]').check();
      }
      await page.locator('textarea').fill('steady wave');
      const saved = page.waitForResponse((r) => r.request().method() === 'PUT');
      await page.getByRole('button', { name: 'Save and next' }).click();
      expect((await saved).status()).toBe(200);
      await page.waitForSelector('text=1 scored');
      await frameOf(2);
      // Let the piece draw before the screenshot.
      await page.waitForTimeout(500);
      await page.waitForSelector('text=Show the brief');
      await page.screenshot({
        path: path.join(SCREENSHOT_DIR, 'scoring-handles.png'),
        fullPage: true,
      });

      // Fullscreen shows the same frame: entering it asks the API for nothing, its Reload mints a new
      // render URL through the handle, and the DOM in fullscreen goes through the leak check with the rest.
      const apiCalls = () =>
        exchanges.filter(
          (e) =>
            /^(GET|POST|PUT|PATCH|DELETE) /.test(e.where) &&
            new URL(e.text).pathname.startsWith('/api/'),
        ).length;
      const callsBefore = apiCalls();
      await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
      await page.waitForFunction('document.fullscreenElement !== null');
      expect(apiCalls()).toBe(callsBefore);
      exchanges.push({ where: 'DOM in fullscreen', text: await page.content(), ours: true });
      await page.locator('.output-frame__controls').getByRole('button', { name: 'Reload' }).click();
      await frameOf(3);
      await page.getByRole('button', { name: 'Exit fullscreen' }).click();
      await page.waitForFunction('document.fullscreenElement === null');

      // The DOM, the iframe src and the framed document too.
      exchanges.push({ where: 'DOM', text: await page.content(), ours: true });
      for (const frame of page.frames()) {
        exchanges.push({ where: `frame URL ${frame.url()}`, text: frame.url(), ours: true });
      }
      await Promise.all(pending);
    } finally {
      await page.close();
    }

    // The recorder saw the traffic that matters, so an empty leak list means something.
    const wheres = exchanges.map((e) => e.where);
    expect(
      wheres.some((w) => w.startsWith('response to GET') && w.includes('/api/scoring/queue')),
    ).toBe(true);
    expect(
      wheres.some((w) => w.startsWith('response to GET') && w.includes('/api/scoring/render-url/')),
    ).toBe(true);
    expect(
      wheres.some((w) => w.startsWith('body of PUT') && w.includes('/api/scoring/scores/')),
    ).toBe(true);
    expect(wheres.some((w) => w.startsWith(`response to GET ${renderOrigin}/o/`))).toBe(true);
    expect(
      wheres.some((w) => w.startsWith('response to GET') && w.includes('/api/auth/session')),
    ).toBe(true);
    expect(wheres.some((w) => w.startsWith(`GET ${renderOrigin}/probe`))).toBe(true);
    expect(wheres.some((w) => w.startsWith('response to GET') && w.includes('/api/prompts/'))).toBe(
      true,
    );

    const secrets = storedSecrets(db);
    expect(secrets.length).toBeGreaterThan(outputIds.length * 3);
    expect(findLeaks(exchanges, secrets)).toEqual([]);

    // The save went through the handle into the same score table as before: one blind row.
    const rows = db.prepare('SELECT output_id, blind, comment FROM score').all() as {
      output_id: string;
      blind: number;
      comment: string;
    }[];
    expect(rows).toHaveLength(1);
    expect(outputIds).toContain(rows[0]!.output_id);
    expect(rows[0]).toMatchObject({ blind: 1, comment: 'steady wave' });
  }, 60_000);

  // The designed themes add DOM (id spans, the margin mosaic) and requests (bundled fonts) to
  // scoring mode, so the same recorder runs once per theme, with the choice stored the way the picker does.
  it.each(['panel', 'wire'])(
    'sends and shows nothing to unblind in the %s theme',
    async (theme) => {
      const exchanges: Exchange[] = [];
      const pending: Promise<void>[] = [];
      let renderLoads = 0;
      const isOurs = (url: string) =>
        url.startsWith(renderOrigin) || new URL(url).pathname.startsWith('/api/');

      const page: Page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
      // Scripts as strings: the server's tsconfig has no DOM types (see render/sandbox.browser.test.ts).
      await page.addInitScript(`localStorage.setItem('artscii-theme', ${JSON.stringify(theme)})`);
      page.on('request', (req) => {
        exchanges.push({ where: `${req.method()} ${req.url()}`, text: req.url(), ours: true });
        const body = req.postData();
        if (body) {
          exchanges.push({
            where: `body of ${req.method()} ${req.url()}`,
            text: body,
            ours: isOurs(req.url()),
          });
        }
      });
      page.on('response', (res) => {
        const where = `response to ${res.request().method()} ${res.url()}`;
        const ours = isOurs(res.url());
        if (res.url().startsWith(`${renderOrigin}/o/`) && res.status() === 200) renderLoads += 1;
        exchanges.push({ where: `headers of ${where}`, text: JSON.stringify(res.headers()), ours });
        pending.push(
          res.body().then(
            (body) => void exchanges.push({ where, text: body.toString('utf8'), ours }),
            () => undefined,
          ),
        );
      });

      try {
        await page.goto(`${appOrigin}/#/scoring/${SEED}`);
        await until(() => renderLoads >= 1, 20_000);
        await page.waitForSelector('[role=radiogroup]');
        await page.evaluate('document.fonts.ready.then(() => undefined)');
        expect(await page.evaluate('document.documentElement.dataset.theme')).toBe(theme);
        await page.screenshot({ path: path.join(SCREENSHOT_DIR, `scoring-${theme}.png`) });
        exchanges.push({ where: 'DOM', text: await page.content(), ours: true });
        for (const frame of page.frames()) {
          exchanges.push({ where: `frame URL ${frame.url()}`, text: frame.url(), ours: true });
        }
        await Promise.all(pending);
      } finally {
        await page.close();
      }

      const wheres = exchanges.map((e) => e.where);
      // The theme's own requests were recorded too, so they are part of what was checked.
      expect(wheres.some((w) => w.startsWith('response to GET') && w.endsWith('.woff2'))).toBe(
        true,
      );
      expect(
        wheres.some(
          (w) => w.startsWith('response to GET') && w.includes('/api/scoring/render-url/'),
        ),
      ).toBe(true);
      expect(findLeaks(exchanges, storedSecrets(db))).toEqual([]);
    },
    60_000,
  );
});
