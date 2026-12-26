// A page that crashes in the main or portrait run, in a real Chromium: the job completes once, `renders` fails
// when the crash came before the last still, what was measured before the crash keeps its result, what was not warns
// with a reason naming the crash, and the input runs still run. A worker error without Chromium's crash signal still
// fails the job and releases it for another attempt, and the next job gets a working browser.
//
// No fixture allocates memory to crash: the fixture writes a console line, and the test's browser answers it over the
// DevTools protocol with Page.crash (kills that page's renderer the way an out-of-memory renderer dies), as in
// input-crash.browser.test.ts.
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  RUNTIME_CHECK_IDS,
  type CheckCompleteRequest,
  type CheckId,
  type CheckJob,
  type CheckPlan,
} from '@artscii/shared/checks';
import type { CaptureClient, CheckClient } from '../client.ts';
import { launchCaptureBrowser } from '../harness/browser.ts';
import { BROWSER_CLOSE_HOOK_MS, closeBrowser } from '../harness/close-browser.ts';
import { createCaptureWorker } from '../worker.ts';
import { runChecks } from './index.ts';

const CHECKS = new URL('./', import.meta.url);
const PAGES: Record<string, URL> = {
  'crash-on-load': new URL('./crash-fixtures/crash-on-load.html', CHECKS),
  'crash-after-load': new URL('./crash-fixtures/crash-after-load.html', CHECKS),
  'crash-in-portrait': new URL('./crash-fixtures/crash-in-portrait.html', CHECKS),
  healthy: new URL('./renders/fixtures/pass.html', CHECKS),
};
/** Where crash-on-load's document is held back, so its load event cannot come before the crash. */
const HOLD = '<!-- artscii-test:hold -->';
const HOLD_MS = 5000;

/**
 * The crash in crash-after-load comes at 1.8 s: after the second still (1.3 s), the glyph readout (1.1 s) and the
 * fps start (1.2 s); before the third still (2.6 s), the fps end (2.7 s), the error window's end (3 s) and the heap at
 * the end (3.2 s).
 */
const PLAN: CheckPlan = {
  viewport: { width: 640, height: 360 },
  portraitViewport: { width: 360, height: 640 },
  stillTimesMs: [300, 1300, 2600],
  errorWindowMs: 3000,
  glyphWindowMs: 1000,
  fpsStartMs: 1200,
  fpsWindowMs: 1500,
  memoryStartMs: 200,
  memoryEndMs: 3200,
  portraitAtMs: 400,
  skip: [],
  timeoutMs: 90_000,
};
const NO_INPUT: CheckId[] = ['interaction', 'media-input'];

describe('main and portrait runs whose page crashes in Chromium', () => {
  let browser: Browser;
  let server: http.Server;
  let origin: string;
  /** Applied to every page of every context the checks open; set per test. */
  let onPage: ((page: Page) => void) | null = null;
  let crashes = 0;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const m = /^\/o\/([a-z-]+)\/$/.exec(req.url ?? '');
      const file = m ? PAGES[m[1]!] : undefined;
      if (!file) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
        return;
      }
      const html = readFileSync(file, 'utf8');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      const at = html.indexOf(HOLD);
      if (at < 0) {
        res.end(html);
        return;
      }
      // The first part, padded so the parser runs its script at once, then the rest after a while.
      res.write(`${html.slice(0, at)}<!-- ${'.'.repeat(4096)} -->\n`);
      const timer = setTimeout(() => res.end(html.slice(at)), HOLD_MS);
      res.on('close', () => clearTimeout(timer));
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
          if (m.type() !== 'log' || m.text() !== 'artscii-test:crash-me') return;
          crashes += 1;
          void context
            .newCDPSession(page)
            .then((cdp) => cdp.send('Page.crash'))
            // The page is gone before the call can answer.
            .catch(() => undefined);
        });
      });
      return context;
    };
  }, 90_000);

  afterAll(async () => {
    await closeBrowser(browser);
    server?.closeAllConnections();
    await new Promise((resolve) => server?.close(resolve));
  }, BROWSER_CLOSE_HOOK_MS);

  async function run(fixture: string, plan: CheckPlan = PLAN) {
    crashes = 0;
    const out = await runChecks(browser, `${origin}/o/${fixture}/`, plan);
    const byId = new Map(out.results.map((r) => [r.checkId, r]));
    // Printed with a failure, so a reviewer sees what each check said.
    const say = JSON.stringify(out.results).slice(0, 6000);
    expect(
      out.results.map((r) => r.checkId),
      say,
    ).toEqual(RUNTIME_CHECK_IDS.filter((id) => !plan.skip.includes(id)));
    expect(out.browserStuck).toBe(false);
    const missing = (id: CheckId) => byId.get(id)!.details.missing;
    return { byId, say, missing };
  }

  it('a crash on load fails `renders`, warns the rest, and the input runs still run', async () => {
    const { byId, say, missing } = await run('crash-on-load');
    // The main run, the portrait run and both input runs: each loaded the page and lost it.
    expect(crashes, 'the harness crashed each run once').toBe(4);
    const reason = 'the page crashed before its load event in the main run';
    expect(byId.get('renders'), say).toMatchObject({
      status: 'fail',
      value: null,
      details: { crashed: reason, planned: 3, stills: [] },
    });
    // The host's memory at the crash, so a crash the capture host caused can be told apart (Page.crash is no OOM).
    const host = byId.get('renders')!.details.host as { oomKills: number | null; totalMb: number };
    expect(host.totalMb, say).toBeGreaterThan(0);
    expect(host.oomKills === null || host.oomKills === 0, say).toBe(true);
    for (const id of ['animates', 'colour', 'responsive'] as const) {
      expect(byId.get(id), `${id}: ${say}`).toMatchObject({ status: 'warn', value: null });
      expect(missing(id), id).toBe(reason);
    }
    for (const id of ['glyph-medium', 'fps', 'memory'] as const) {
      expect(byId.get(id)!.status, `${id}: ${say}`).toBe('warn');
      expect(missing(id), id).toBe(`${reason}, before this was measured`);
    }
    expect(byId.get('no-errors'), say).toMatchObject({
      status: 'warn',
      details: { missing: `${reason}, before the error window ended` },
    });
    expect(byId.get('no-network')!.status, say).toBe('pass');
    expect(missing('interaction')).toBe(
      'the page crashed in the run with pointer input before any input was sent, so the run was ended',
    );
    expect(missing('media-input')).toBe(
      'the page crashed in the run with the sample file before any input was sent, so the run was ended',
    );
  }, 90_000);

  it('a crash 1.8 s into the main run keeps what was measured before it', async () => {
    const { byId, say, missing } = await run('crash-after-load');
    // The main run and the pointer run; the portrait and media runs were closed before the page's timer came.
    expect(crashes, 'the harness crashed the main and pointer runs').toBe(2);
    const renders = byId.get('renders')!;
    expect(renders, say).toMatchObject({ status: 'fail', value: null });
    const reason = renders.details.crashed as string;
    expect(reason).toMatch(/^the page crashed \d+\.\d s after its load event in the main run$/);
    // The two stills before the crash, both showing the piece.
    expect(renders.details.stills, say).toHaveLength(2);
    for (const id of ['animates', 'colour', 'responsive'] as const) {
      expect(byId.get(id), `${id}: ${say}`).toMatchObject({ status: 'warn', value: null });
      expect(missing(id), id).toBe(reason);
    }
    for (const id of ['fps', 'memory'] as const) {
      expect(byId.get(id)!.status, `${id}: ${say}`).toBe('warn');
      expect(missing(id), id).toBe(`${reason}, before this was measured`);
    }
    expect(byId.get('no-errors'), say).toMatchObject({
      status: 'warn',
      details: { missing: `${reason}, before the error window ended` },
    });
    // Read before the crash: a verdict of its own, not the crash.
    expect(missing('glyph-medium'), say).toBeUndefined();
    expect(byId.get('no-network')!.status, say).toBe('pass');
    // The input runs still ran: the pointer run met the same crash in its own page, the media run found no file
    // input (its own fail) and ended before the crash.
    expect(byId.get('interaction')!.status, say).toBe('warn');
    expect(missing('interaction')).toMatch(/^the page crashed /);
    expect(byId.get('media-input'), say).toMatchObject({
      status: 'fail',
      details: { fileInputs: 0 },
    });
  }, 90_000);

  it('a crash in the portrait run warns `responsive` only', async () => {
    const { byId, say, missing } = await run('crash-in-portrait', { ...PLAN, skip: NO_INPUT });
    expect(crashes, 'the harness crashed the portrait run once').toBe(1);
    expect(byId.get('responsive'), say).toMatchObject({ status: 'warn' });
    expect(missing('responsive')).toMatch(
      /^the page crashed \d+\.\d s after its load event in the portrait run, before its still$/,
    );
    for (const id of ['no-network', 'no-errors', 'renders', 'animates', 'colour'] as const) {
      expect(byId.get(id)!.status, `${id}: ${say}`).toBe('pass');
    }
    for (const id of ['glyph-medium', 'fps', 'memory'] as const) {
      expect(missing(id), `${id}: ${say}`).toBeUndefined();
    }
  }, 90_000);

  it('through the worker: a crash completes the job once, a worker error releases it, the next job runs', async () => {
    const plan: CheckPlan = { ...PLAN, skip: NO_INPUT };
    const jobs: CheckJob[] = [];
    const completed: { jobId: string; request: CheckCompleteRequest }[] = [];
    const failed: { jobId: string; error: string; retry: boolean }[] = [];
    const job = (jobId: string, fixture: string): CheckJob => ({
      jobId,
      outputId: `out-${jobId}`,
      renderUrl: `${origin}/o/${fixture}/`,
      leaseExpiresAt: new Date(Date.now() + 600_000).toISOString(),
      attempts: 1,
      heartbeatMs: 30_000,
      plan,
    });
    const checks: CheckClient = {
      claim: async () => jobs.shift() ?? null,
      heartbeat: async () => ({ ok: true }),
      complete: async (jobId, request) => {
        completed.push({ jobId, request });
        return { ok: true };
      },
      fail: async (jobId, _workerId, error, retry) => {
        failed.push({ jobId, error, retry });
        return { ok: true };
      },
    };
    const captures: CaptureClient = {
      claim: async () => null,
      heartbeat: async () => ({ ok: true }),
      complete: async () => ({ ok: true }),
      fail: async () => ({ ok: true }),
    };
    const worker = createCaptureWorker({
      client: captures,
      checks: { client: checks, measuredOn: 'test-host' },
      workerId: 'crash-test',
      renderOrigin: origin,
      pollMs: 100,
      log: { info: () => undefined, warn: () => undefined },
      launch: async () => browser,
    });
    const statusOf = (jobId: string, id: CheckId) =>
      completed.find((c) => c.jobId === jobId)!.request.results.find((r) => r.checkId === id)!
        .status;

    jobs.push(job('crashed', 'crash-on-load'));
    expect(await worker.runOnce()).toBe('done');
    expect(failed).toEqual([]);
    expect(completed.map((c) => c.jobId)).toEqual(['crashed']);
    expect(statusOf('crashed', 'renders')).toBe('fail');

    // The stills fail in the worker, the way a bug in the stills path would; the page itself is fine.
    let patched = false;
    onPage = (page) => {
      if (patched) return;
      patched = true;
      page.screenshot = () => Promise.reject(new TypeError('worker bug in the stills path'));
    };
    jobs.push(job('buggy', 'healthy'));
    try {
      expect(await worker.runOnce()).toBe('released');
    } finally {
      onPage = null;
    }
    expect(failed).toEqual([
      { jobId: 'buggy', error: 'worker bug in the stills path', retry: true },
    ]);

    jobs.push(job('healthy', 'healthy'));
    expect(await worker.runOnce()).toBe('done');
    expect(statusOf('healthy', 'renders')).toBe('pass');
    expect(completed.map((c) => c.jobId)).toEqual(['crashed', 'healthy']);
    expect(browser.isConnected()).toBe(true);
    await worker.stop();
  }, 90_000);
});
