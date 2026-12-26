// End to end in a real Chromium: an output stored by a manual run, the static sweep, the real render listener
// with ADR 0002's CSP, the check job API over HTTP and the capture worker from workers/capture. Needs Playwright's
// Chromium (`npx playwright-core install chromium-headless-shell` once).
import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import type { Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCaptureClient, createCheckClient } from '@artscii/capture/client';
import { runChecks } from '@artscii/capture/checks/index';
import { launchCaptureBrowser } from '@artscii/capture/harness/browser';
import { BROWSER_CLOSE_HOOK_MS, closeBrowser } from '@artscii/capture/harness/close-browser';
import { createCaptureWorker, type CaptureWorker } from '@artscii/capture/worker';
import {
  CHECK_JOB_KIND,
  RUNTIME_CHECK_IDS,
  STATIC_CHECK_IDS,
  outputChecksApiPath,
  type CheckPlan,
  type OutputChecks,
} from '@artscii/shared/checks';
import { createStoredOutputResolver } from '../outputs/resolver.ts';
import { buildRenderApp } from '../render/render-app.ts';
import { checkTestServer, type CheckTestServer } from './test-helpers.ts';

const PLAN: Omit<CheckPlan, 'skip'> = {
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
  timeoutMs: 20_000,
};

const fixture = (path: string) =>
  readFileSync(
    new URL(`../../../../workers/capture/src/checks/${path}.html`, import.meta.url),
    'utf8',
  );

describe('checks end to end', () => {
  let server: CheckTestServer;
  let render: FastifyInstance;
  let browser: Browser;
  let worker: CaptureWorker;
  let serverUrl: string;
  let renderOrigin: string;
  const renderHits: string[] = [];

  beforeAll(async () => {
    server = await checkTestServer({ renderOrigin: 'http://render.invalid:8788', plan: PLAN });
    render = buildRenderApp({
      signer: server.signer,
      resolver: createStoredOutputResolver(server.db, server.dataDir),
      appOrigins: ['http://localhost:5173'],
    });
    render.addHook('onRequest', async (req) => {
      renderHits.push(req.url);
    });
    renderOrigin = await render.listen({ host: '127.0.0.1', port: 0 });
    serverUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await launchCaptureBrowser(renderOrigin);
    worker = createCaptureWorker({
      client: createCaptureClient(serverUrl),
      checks: { client: createCheckClient(serverUrl), measuredOn: 'test-host' },
      workerId: 'check-test',
      renderOrigin,
      pollMs: 100,
      log: { info: () => undefined, warn: () => undefined },
      launch: async () => browser,
    });
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
    await closeBrowser(browser);
    await render?.close();
    await server?.cleanup();
  }, BROWSER_CLOSE_HOOK_MS);

  const checksOf = async (outputId: string): Promise<OutputChecks> => {
    const res = await fetch(`${serverUrl}${outputChecksApiPath(outputId)}`);
    expect(res.status).toBe(200);
    return (await res.json()) as OutputChecks;
  };
  const status = (checks: OutputChecks) =>
    Object.fromEntries(checks.current.map((r) => [r.checkId, r.status]));

  it('checks a clean glyph piece: static on the sweep, runtime through the worker', async () => {
    const outputId = await server.addOutput(fixture('glyph-medium/fixtures/pass-atlas'));
    expect(server.checks.sweepStatic()).toEqual([outputId]);

    // The capture job comes first; the check job once no capture is queued.
    expect(await worker.runOnce()).toBe('done');
    renderHits.length = 0;
    expect(await worker.runOnce()).toBe('done');
    // The main viewport and the portrait: the signed document twice, nothing else.
    expect(renderHits).toHaveLength(2);
    for (const hit of renderHits) {
      expect(hit).toMatch(new RegExp(`^/o/${outputId}/\\?exp=\\d+&sig=[\\w-]{43}$`));
    }

    const checks = await checksOf(outputId);
    expect(checks.current).toHaveLength(STATIC_CHECK_IDS.length + RUNTIME_CHECK_IDS.length);
    expect(status(checks)).toMatchObject({
      'single-file': 'pass',
      size: 'pass',
      'no-navigation': 'pass',
      'no-network': 'pass',
      'no-errors': 'pass',
      renders: 'pass',
      animates: 'pass',
      'glyph-medium': 'pass',
    });
    expect(checks.hardFailures).toEqual([]);
    // The input checks are n/a for an animated piece: stored by the server, with no host or job of their own.
    expect(status(checks)).toMatchObject({ interaction: 'n/a', 'media-input': 'n/a' });
    const runtime = checks.current.filter(
      (r) => RUNTIME_CHECK_IDS.includes(r.checkId) && r.status !== 'n/a',
    );
    expect(runtime.every((r) => r.measuredOn === 'test-host' && r.jobId === checks.job!.id)).toBe(
      true,
    );
    expect(checks.job).toMatchObject({ status: 'done' });
  }, 60_000);

  it('counts what the CSP refused as network, and flags the hard failure', async () => {
    renderHits.length = 0;
    const outputId = await server.addOutput(fixture('no-network/fixtures/fail'));
    expect(await worker.runOnce()).toBe('done'); // capture
    expect(await worker.runOnce()).toBe('done'); // checks

    const checks = await checksOf(outputId);
    const network = checks.current.find((r) => r.checkId === 'no-network')!;
    expect(network.status).toBe('fail');
    expect(network.details.refusedByCsp).toBeGreaterThanOrEqual(2);
    expect(checks.hardFailures).toContain('no-network');
    // The browser's own CSP messages are not the piece's console errors.
    const errors = checks.current.find((r) => r.checkId === 'no-errors')!;
    expect(errors.status, JSON.stringify(errors.details)).toBe('pass');
  }, 60_000);

  it('goes idle when every output is captured and checked', async () => {
    expect(await worker.runOnce()).toBe('idle');
    const jobs = server.db.prepare(`SELECT status FROM job WHERE kind = ?`).all(CHECK_JOB_KIND) as {
      status: string;
    }[];
    expect(jobs.map((j) => j.status)).toEqual(['done', 'done']);
  });

  // The render origin's sandbox and CSP are what a media piece really runs under: the sample has to reach it as a
  // File and play from a blob: URL there. Run directly, since no released prompt is in the media tier yet.
  it('feeds the media sample to a piece behind the render CSP', async () => {
    const outputId = await server.addOutput(fixture('media-input/fixtures/pass-video'));
    renderHits.length = 0;
    const url = `${renderOrigin}${server.signer.sign(outputId).path}`;
    const skip = RUNTIME_CHECK_IDS.filter((id) => id !== 'media-input');
    const out = await runChecks(browser, url, { ...PLAN, skip });
    const media = out.results.find((r) => r.checkId === 'media-input')!;
    expect(media.status, JSON.stringify(media.details).slice(0, 2000)).toBe('pass');
    expect(media.details.best).toMatchObject({ sample: 'video' });
    // Main viewport, portrait and the media run: the signed document three times, nothing else.
    expect(renderHits).toHaveLength(3);
    expect(out.blockedCount).toBe(0);
  }, 60_000);
});
