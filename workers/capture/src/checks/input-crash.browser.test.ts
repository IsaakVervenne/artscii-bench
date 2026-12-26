// A page that crashes or whose tab closes under input, in a real Chromium: only its input check warns, with a
// reason naming the crash, every other check's result comes back, and runChecks returns (the job completes). A
// worker error without Chromium's crash signal still fails the job.
//
// No fixture allocates memory to crash: the fixture writes a console line, and the test's browser answers it over
// the DevTools protocol, with Page.crash (kills that page's renderer the way an out-of-memory renderer dies) or
// Page.close (closes the target from the browser's side).
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RUNTIME_CHECK_IDS, type CheckId, type CheckPlan } from '@artscii/shared/checks';
import { launchCaptureBrowser } from '../harness/browser.ts';
import { BROWSER_CLOSE_HOOK_MS, closeBrowser } from '../harness/close-browser.ts';
import { runChecks } from './index.ts';

const FIXTURES = new URL('../input/fixtures/', import.meta.url);
const ASKS: Record<string, 'Page.crash' | 'Page.close'> = {
  'artscii-test:crash-me': 'Page.crash',
  'artscii-test:close-me': 'Page.close',
};

const PLAN: CheckPlan = {
  viewport: { width: 640, height: 360 },
  portraitViewport: { width: 360, height: 640 },
  stillTimesMs: [300, 700, 1100],
  errorWindowMs: 1200,
  glyphWindowMs: 1000,
  fpsStartMs: 1200,
  fpsWindowMs: 1000,
  memoryStartMs: 200,
  memoryEndMs: 2400,
  portraitAtMs: 400,
  skip: [],
  timeoutMs: 60_000,
};

/** Checks whose result does not depend on the input runs; the fixtures pass all of them. */
const IDLE_CHECKS: CheckId[] = ['no-network', 'renders', 'animates', 'colour', 'responsive'];

describe('input runs whose page crashes in Chromium', () => {
  let browser: Browser;
  let server: http.Server;
  let origin: string;
  /** Applied to every page of every context the checks open; set per test. */
  let onPage: ((page: Page) => void) | null = null;
  let crashes = 0;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const m = /^\/o\/(crash-on-pointer|crash-on-file|close-on-pointer)\/$/.exec(req.url ?? '');
      if (!m) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(readFileSync(new URL(`${m[1]}.html`, FIXTURES)));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await launchCaptureBrowser(origin);
    // This file's own browser: every context the checks open gets the crash handler, and the test's page hook.
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async (...args: Parameters<Browser['newContext']>) => {
      const context: BrowserContext = await newContext(...args);
      context.on('page', (page) => {
        onPage?.(page);
        page.on('console', (m) => {
          const method = m.type() === 'log' ? ASKS[m.text()] : undefined;
          if (!method) return;
          crashes += 1;
          void context
            .newCDPSession(page)
            .then((cdp) => cdp.send(method))
            // The page is gone before the call can answer.
            .catch(() => undefined);
        });
      });
      return context;
    };
  }, 90_000);

  afterAll(async () => {
    await closeBrowser(browser);
    await new Promise((resolve) => server?.close(resolve));
  }, BROWSER_CLOSE_HOOK_MS);

  async function run(fixture: string) {
    crashes = 0;
    const out = await runChecks(browser, `${origin}/o/${fixture}/`, PLAN);
    const byId = new Map(out.results.map((r) => [r.checkId, r]));
    // Printed with a failure, so a reviewer sees what each check said.
    const say = JSON.stringify(out.results).slice(0, 4000);
    expect(
      out.results.map((r) => r.checkId),
      say,
    ).toEqual(RUNTIME_CHECK_IDS);
    for (const id of IDLE_CHECKS) expect(byId.get(id)!.status, `${id}: ${say}`).toBe('pass');
    expect(out.browserStuck).toBe(false);
    return { byId, say };
  }

  it('a renderer crash under pointer input warns `interaction` only; the job completes', async () => {
    const { byId, say } = await run('crash-on-pointer');
    expect(crashes, 'the harness crashed the page once').toBe(1);
    expect(byId.get('interaction'), say).toMatchObject({ status: 'warn', value: null });
    expect(byId.get('interaction')!.details.missing).toBe(
      'the page crashed under pointer input, so the run was ended',
    );
    // The media run after it still ran in a fresh page: no file input, which is that check's own fail.
    expect(byId.get('media-input'), say).toMatchObject({ status: 'fail' });
    expect(byId.get('media-input')!.details).toMatchObject({ fileInputs: 0 });
  }, 90_000);

  it('a renderer crash after the file was chosen warns `media-input` only', async () => {
    const { byId, say } = await run('crash-on-file');
    expect(crashes, 'the harness crashed the page once').toBe(1);
    expect(byId.get('media-input'), say).toMatchObject({ status: 'warn', value: null });
    expect(byId.get('media-input')!.details.missing).toBe(
      'the page crashed after the file was chosen, so the run was ended',
    );
    // The pointer run before it finished normally: the piece follows the pointer.
    expect(byId.get('interaction')!.details, say).not.toHaveProperty('missing');
  }, 90_000);

  it('a tab Chromium closes under pointer input warns `interaction` only', async () => {
    const { byId, say } = await run('close-on-pointer');
    expect(crashes, 'the harness closed the page once').toBe(1);
    expect(byId.get('interaction'), say).toMatchObject({ status: 'warn', value: null });
    expect(byId.get('interaction')!.details.missing).toBe(
      "the page's tab closed under pointer input, so the run was ended",
    );
    expect(byId.get('media-input'), say).toMatchObject({ status: 'fail' });
  }, 90_000);

  it('a worker error without a crash signal still fails the job', async () => {
    // The pointer moves fail in the worker, the way a bug in the input code would; the page itself is fine.
    onPage = (page) => {
      page.mouse.move = () => Promise.reject(new TypeError('worker bug in the pointer path'));
    };
    try {
      await expect(runChecks(browser, `${origin}/o/close-on-pointer/`, PLAN)).rejects.toThrow(
        'worker bug in the pointer path',
      );
    } finally {
      onPage = null;
    }
  }, 90_000);
});
