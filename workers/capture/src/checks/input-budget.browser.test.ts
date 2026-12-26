// A piece that hangs only under input, in a real Chromium: the input run is closed when its budget runs out,
// only its check warns, and every other check's result comes back well before the job's deadline. The fixtures are
// served without a CSP, so the dialogs a piece opens really open (and Playwright dismisses them).
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RUNTIME_CHECK_IDS, type CheckId, type CheckPlan } from '@artscii/shared/checks';
import { launchCaptureBrowser } from '../harness/browser.ts';
import { BROWSER_CLOSE_HOOK_MS, closeBrowser } from '../harness/close-browser.ts';
import { runChecks } from './index.ts';
import { inputRunBudgetMs, JOB_RESERVE_MS } from './input-budget.ts';

const FIXTURES = new URL('../input/fixtures/', import.meta.url);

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
  // The pointer run's budget is 29.35 s whatever the plan (ADR 0018), and it must end before the job's reserve.
  timeoutMs: 60_000,
};

/** Checks whose result does not depend on the input runs; the fixtures pass all of them. */
const IDLE_CHECKS: CheckId[] = ['no-network', 'renders', 'animates', 'colour', 'responsive'];

describe('input runs under their own budget in Chromium', () => {
  let browser: Browser;
  let server: http.Server;
  let origin: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const m = /^\/o\/(hang-on-pointer|hang-on-file)\/$/.exec(req.url ?? '');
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
  }, 90_000);

  afterAll(async () => {
    await closeBrowser(browser);
    await new Promise((resolve) => server?.close(resolve));
  }, BROWSER_CLOSE_HOOK_MS);

  async function run(fixture: string, plan: CheckPlan) {
    const started = performance.now();
    const out = await runChecks(browser, `${origin}/o/${fixture}/`, plan);
    const elapsed = performance.now() - started;
    const byId = new Map(out.results.map((r) => [r.checkId, r]));
    // Printed with a failure, so a reviewer sees what each check said.
    const say = JSON.stringify(out.results).slice(0, 4000);
    expect(
      out.results.map((r) => r.checkId),
      say,
    ).toEqual(RUNTIME_CHECK_IDS);
    for (const id of IDLE_CHECKS) expect(byId.get(id)!.status, `${id}: ${say}`).toBe('pass');
    expect(out.browserStuck).toBe(false);
    return { byId, elapsed, say };
  }

  it('closes a run that hangs on the first pointer move; only `interaction` warns', async () => {
    const { byId, elapsed, say } = await run('hang-on-pointer', PLAN);
    expect(byId.get('interaction'), say).toMatchObject({ status: 'warn', value: null });
    expect(String(byId.get('interaction')!.details.missing)).toMatch(
      /stalled under input: the run with pointer input did not finish within 29\.4 s/,
    );
    // The media run after it still ran: the page has no file input, which is that check's own fail.
    expect(byId.get('media-input')).toMatchObject({ status: 'fail' });
    expect(byId.get('media-input')!.details).toMatchObject({ fileInputs: 0 });
    // The budget, not the job deadline, ended it, with the reserve to spare.
    expect(elapsed).toBeGreaterThan(inputRunBudgetMs('interaction', PLAN));
    expect(elapsed).toBeLessThan(PLAN.timeoutMs - JOB_RESERVE_MS);
  }, 90_000);

  it('closes a run that hangs in its file input handler; only `media-input` warns', async () => {
    const { byId, elapsed, say } = await run('hang-on-file', PLAN);
    expect(byId.get('media-input'), say).toMatchObject({ status: 'warn', value: null });
    expect(String(byId.get('media-input')!.details.missing)).toMatch(
      /stalled under input: the run with the sample file did not finish within 11\.9 s/,
    );
    // The pointer run before it finished normally: the piece follows the pointer.
    expect(byId.get('interaction')!.details).not.toHaveProperty('missing');
    expect(elapsed).toBeGreaterThan(inputRunBudgetMs('media-input', PLAN));
    expect(elapsed).toBeLessThan(PLAN.timeoutMs - JOB_RESERVE_MS);
  }, 90_000);

  it('ends an input run early enough to keep the reserve when the job deadline is near', async () => {
    // 16 s leaves about 3 s for the pointer run after the main runs and nothing for the media run.
    const plan = { ...PLAN, timeoutMs: 16_000 };
    const { byId, elapsed, say } = await run('hang-on-pointer', plan);
    // The job's deadline, not the run's own budget, cut it short: the reason does not blame the piece.
    expect(String(byId.get('interaction')!.details.missing), say).toMatch(
      /^the check job had only \d+(\.\d)? s left for the run with pointer input, and the run did not finish/,
    );
    expect(byId.get('media-input')).toMatchObject({ status: 'warn', value: null });
    expect(String(byId.get('media-input')!.details.missing)).toMatch(/no time left/);
    expect(elapsed).toBeLessThan(plan.timeoutMs - JOB_RESERVE_MS / 2);
  }, 90_000);
});
