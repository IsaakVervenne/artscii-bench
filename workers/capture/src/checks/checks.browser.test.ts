// Every runtime check against its fixtures in a real Chromium (`npx playwright-core install chromium-headless-shell`
// once), with a short plan. The fixtures come from a bare HTTP server without a CSP, as in
// harness/guard.browser.test.ts, so `no-network` counts what the guard stopped; apps/server/src/checks/
// checks.browser.test.ts runs a piece through the real render listener, where the CSP refuses it first.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  checkResultUploadSchema,
  RUNTIME_CHECK_IDS,
  type CheckId,
  type CheckPlan,
  type CheckStatus,
} from '@artscii/shared/checks';
import { CaptureTimeout } from '../capture.ts';
import { launchCaptureBrowser } from '../harness/browser.ts';
import { BROWSER_CLOSE_HOOK_MS, closeBrowser } from '../harness/close-browser.ts';
import { ENDLESS_LOOP_PAGE } from '../harness/test-pages.ts';
import { runChecks, type RunChecksResult } from './index.ts';

const SHORT_PLAN: CheckPlan = {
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
  // `interaction`'s input run keeps its own 19.35 s timeline (ADR 0018), whatever the plan's still times.
  timeoutMs: 45_000,
};

/**
 * A piece that answers for the hooks: `JSON.stringify` in every readout calls this `toJSON`, so each readout
 * comes back as a string far over the worker's cap.
 */
const SPOOFING_PAGE = `<!DOCTYPE html><html><body style="margin:0;background:#000">
<canvas id="c" width="400" height="300"></canvas>
<script>
Object.prototype.toJSON = function () { return 'x'.repeat(3000000); };
const ctx = document.getElementById('c').getContext('2d');
let t = 0;
(function frame() {
  t += 1;
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, 400, 300);
  ctx.fillStyle = '#e33'; ctx.beginPath(); ctx.arc(200, 150, 50 + (t % 40), 0, 7); ctx.fill();
  requestAnimationFrame(frame);
})();
</script></body></html>`;

/** Fixture file name -> the status its check must get. */
const EXPECTED: Record<string, CheckStatus> = {
  pass: 'pass',
  'pass-atlas': 'pass',
  'pass-glow': 'pass',
  'pass-video': 'pass',
  'pass-slow': 'pass',
  fail: 'fail',
  'fail-arcs': 'fail',
  'fail-ignores': 'fail',
  'fail-bursts': 'fail',
  warn: 'warn',
};

/** The input checks open a run each; a fixture of another check skips them, so it loads twice, not four times. */
const INPUT_CHECKS: CheckId[] = ['interaction', 'media-input'];
const skipFor = (check: CheckId): CheckId[] => INPUT_CHECKS.filter((id) => id !== check);

const CHECKS_DIR = new URL('./', import.meta.url);
/** Every fixture's full results, for a reviewer to read (ignored by git). */
const RESULTS_DIR = new URL('../../../../test-results/checks/', import.meta.url);
const fixtures = readdirSync(CHECKS_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .flatMap((d) => {
    let files: string[];
    try {
      files = readdirSync(new URL(`./${d.name}/fixtures/`, CHECKS_DIR));
    } catch {
      return [];
    }
    return files
      .filter((f) => f.endsWith('.html'))
      .map((f) => ({ check: d.name as CheckId, name: f.slice(0, -'.html'.length) }));
  })
  .sort((a, b) => `${a.check}/${a.name}`.localeCompare(`${b.check}/${b.name}`));

// These tests measure real time, so a busy machine can change a verdict. CI runners are shared: they get a second try.
const RETRY = process.env.CI ? 2 : 0;

describe('runtime checks on their fixtures in Chromium', { retry: RETRY }, () => {
  let browser: Browser;
  let server: http.Server;
  let origin: string;
  const hits: string[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      hits.push(req.url ?? '');
      if (req.url === '/o/loop/' || req.url === '/o/spoof/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(req.url === '/o/loop/' ? ENDLESS_LOOP_PAGE : SPOOFING_PAGE);
        return;
      }
      // A query (`?seed=`) reaches the fixture's own script; the path picks the file.
      const m = /^\/o\/([a-z-]+)\/([a-z-]+)\/$/.exec(new URL(req.url ?? '/', 'http://x').pathname);
      const fixture = m && fixtures.find((f) => f.check === m[1] && f.name === m[2]);
      if (!fixture) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        readFileSync(new URL(`./${fixture.check}/fixtures/${fixture.name}.html`, CHECKS_DIR)),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await launchCaptureBrowser(origin);
    rmSync(RESULTS_DIR, { recursive: true, force: true });
    mkdirSync(RESULTS_DIR, { recursive: true });
  }, 60_000);

  afterAll(async () => {
    await closeBrowser(browser);
    await new Promise((resolve) => server?.close(resolve));
  }, BROWSER_CLOSE_HOOK_MS);

  it('has a passing and a failing or warning fixture for every runtime check', () => {
    const byCheck = new Map<string, string[]>();
    for (const f of fixtures) byCheck.set(f.check, [...(byCheck.get(f.check) ?? []), f.name]);
    expect([...byCheck.keys()].sort()).toEqual(
      [
        'animates',
        'colour',
        'fps',
        'glyph-medium',
        'interaction',
        'media-input',
        'memory',
        'no-errors',
        'no-network',
        'renders',
        'responsive',
      ].sort(),
    );
    for (const [check, names] of byCheck) {
      expect(
        names.some((n) => EXPECTED[n] === 'pass'),
        check,
      ).toBe(true);
      expect(
        names.some((n) => EXPECTED[n] !== 'pass'),
        check,
      ).toBe(true);
    }
  });

  for (const fixture of fixtures) {
    const expected = EXPECTED[fixture.name];
    it(`${fixture.check}/${fixture.name} -> ${expected}`, async () => {
      const url = `${origin}/o/${fixture.check}/${fixture.name}/`;
      hits.length = 0;
      const skip = skipFor(fixture.check);
      const out: RunChecksResult = await runChecks(browser, url, { ...SHORT_PLAN, skip });
      writeFileSync(
        new URL(`${fixture.check}-${fixture.name}.json`, RESULTS_DIR),
        `${JSON.stringify(out.results, null, 2)}\n`,
      );
      const result = out.results.find((r) => r.checkId === fixture.check)!;
      // On a mismatch the details say why; print them with the failure.
      expect(
        { status: result.status, value: result.value },
        JSON.stringify(result.details).slice(0, 2000),
      ).toMatchObject({ status: expected });
      // The document once per run (main viewport, portrait and the input check's run), nothing else.
      const runs = 2 + INPUT_CHECKS.filter((id) => !skip.includes(id)).length;
      expect(hits).toEqual(
        Array.from({ length: runs }, () => `/o/${fixture.check}/${fixture.name}/`),
      );
      if (fixture.check === 'no-network' && expected === 'fail') {
        expect(out.blockedCount).toBeGreaterThanOrEqual(2);
      }
    }, 60_000);
  }

  it('interaction fails a piece with random bursts of motion on every seed', async () => {
    // Version 1 passed such a piece whenever its input run caught more bursts than the idle run. Four pages
    // at a time, so the 12 runs take three timelines, not twelve.
    const skip = RUNTIME_CHECK_IDS.filter((id) => id !== 'interaction');
    const seeds = Array.from({ length: 12 }, (_, i) => i + 1);
    const results: { seed: number; status: string; value: number | null }[] = [];
    for (let i = 0; i < seeds.length; i += 4) {
      const batch = await Promise.all(
        seeds.slice(i, i + 4).map(async (seed) => {
          const out = await runChecks(
            browser,
            `${origin}/o/interaction/fail-bursts/?seed=${seed}`,
            {
              ...SHORT_PLAN,
              skip,
            },
          );
          const r = out.results.find((x) => x.checkId === 'interaction')!;
          return { seed, status: r.status, value: r.value, details: r.details };
        }),
      );
      for (const r of batch) results.push({ seed: r.seed, status: r.status, value: r.value });
      writeFileSync(
        new URL(`interaction-fail-bursts-seeds-${i / 4 + 1}.json`, RESULTS_DIR),
        `${JSON.stringify(batch, null, 2)}\n`,
      );
    }
    expect(results.filter((r) => r.status !== 'fail')).toEqual([]);
  }, 180_000);

  it('caps and validates readouts a piece reshapes, and still uploads every result', async () => {
    const out = await runChecks(browser, `${origin}/o/spoof/`, SHORT_PLAN);
    expect(out.results.map((r) => r.checkId)).toEqual(RUNTIME_CHECK_IDS);
    for (const r of out.results) expect(checkResultUploadSchema.safeParse(r).success).toBe(true);
    const glyph = out.results.find((r) => r.checkId === 'glyph-medium')!;
    expect(glyph).toMatchObject({ status: 'warn', value: null });
    expect(String(glyph.details.missing)).toMatch(/over the limit/);
    expect(out.results.find((r) => r.checkId === 'fps')!.status).toBe('warn');
  }, 60_000);

  it('skips planned n/a checks and stops a piece that never loads', async () => {
    const url = `${origin}/o/renders/pass/`;
    const out = await runChecks(browser, url, { ...SHORT_PLAN, skip: ['animates', 'memory'] });
    expect(out.results.map((r) => r.checkId)).not.toContain('animates');
    expect(out.results.map((r) => r.checkId)).not.toContain('memory');

    const started = performance.now();
    const hung = runChecks(browser, `${origin}/o/loop/`, { ...SHORT_PLAN, timeoutMs: 3000 });
    await expect(hung).rejects.toBeInstanceOf(CaptureTimeout);
    expect(performance.now() - started).toBeLessThan(10_000);
  }, 60_000);
});
