// End to end in a real Chromium: an output stored by a manual run, the real render listener with ADR 0002's
// headers, the server's capture API over HTTP and the capture worker from workers/capture. Needs Playwright's
// Chromium (`npx playwright-core install chromium-headless-shell` once). Copies of the captures land in
// test-results/captures/ (ignored) so a reviewer can look at them.
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCaptureClient } from '@artscii/capture/client';
import { launchCaptureBrowser } from '@artscii/capture/harness/browser';
import { BROWSER_CLOSE_HOOK_MS, closeBrowser } from '@artscii/capture/harness/close-browser';
import { networkProbePage, startRecorder } from '@artscii/capture/harness/test-pages';
import { createCaptureWorker, type CaptureWorker } from '@artscii/capture/worker';
import { CAPTURE_JOB_KIND, REALTIME_CAPTURE_PLAN } from '@artscii/shared/captures';
import { REPO_ROOT } from '../config.ts';
import { createStoredOutputResolver } from '../outputs/resolver.ts';
import { FIXTURE_OUTPUTS } from '../render/fixtures.ts';
import { buildRenderApp } from '../render/render-app.ts';
import { captureTestServer, type CaptureTestServer } from './test-helpers.ts';

const SHOTS = path.join(REPO_ROOT, 'test-results', 'captures');

describe('capture worker end to end', () => {
  let server: CaptureTestServer;
  let render: FastifyInstance;
  let browser: Browser;
  let worker: CaptureWorker;
  let outside: Awaited<ReturnType<typeof startRecorder>>;
  const renderHits: string[] = [];

  beforeAll(async () => {
    outside = await startRecorder();
    // The store mints URLs for an origin the worker cannot reach; the worker swaps in its own, as in Docker.
    server = await captureTestServer({ renderOrigin: 'http://render.invalid:8788' });
    render = buildRenderApp({
      signer: server.signer,
      resolver: createStoredOutputResolver(server.db, server.dataDir),
      appOrigins: ['http://localhost:5173'],
    });
    render.addHook('onRequest', async (req) => {
      renderHits.push(req.url);
    });
    const renderOrigin = await render.listen({ host: '127.0.0.1', port: 0 });
    const serverUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await launchCaptureBrowser(renderOrigin);
    worker = createCaptureWorker({
      client: createCaptureClient(serverUrl),
      workerId: 'capture-test',
      renderOrigin,
      pollMs: 100,
      log: { info: () => undefined, warn: () => undefined },
      launch: async () => browser,
    });
    rmSync(SHOTS, { recursive: true, force: true });
    mkdirSync(SHOTS, { recursive: true });
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
    await closeBrowser(browser);
    await render?.close();
    await outside?.close();
    await server?.cleanup();
  }, BROWSER_CLOSE_HOOK_MS);

  const capturesOf = (outputId: string) => server.store.list(outputId);

  it('captures a stored output through the render origin and stores every file', async () => {
    const outputId = await server.addOutput(readFileSync(FIXTURE_OUTPUTS['fixture-wave'], 'utf8'));
    expect(await worker.runOnce()).toBe('done');

    const job = server.db
      .prepare(`SELECT id, status, claimed_by, error FROM job WHERE kind = ?`)
      .get(CAPTURE_JOB_KIND) as { id: string; status: string };
    expect(job).toMatchObject({ status: 'done' });
    // The document request, once, with its signature; nothing else reached the render listener.
    expect(renderHits).toHaveLength(1);
    expect(renderHits[0]).toMatch(new RegExp(`^/o/${outputId}/\\?exp=\\d+&sig=[\\w-]{43}$`));

    const rows = capturesOf(outputId);
    expect(rows.map((r) => `${r.kind} ${r.width}x${r.height}`).sort()).toEqual([
      'contact-sheet 1320x384',
      'still 1280x720',
      'still 1280x720',
      'thumb 320x180',
    ]);
    for (const row of rows) {
      const file = path.join(server.dataDir, row.path);
      const data = readFileSync(file);
      expect(createHash('sha256').update(data).digest('hex')).toBe(row.sha256);
      expect(row.path).toMatch(new RegExp(`/${outputId}/captures/${job.id}/[a-z0-9-]+\\.png$`));
      copyFileSync(file, path.join(SHOTS, `wave-${path.basename(row.path)}`));
    }
    const still = (s: number) => rows.find((r) => r.path.endsWith(`still-0${s}s.png`))!;
    expect(still(1).durationMs).toBeGreaterThanOrEqual(1000);
    expect(still(5).durationMs).toBeGreaterThanOrEqual(5000);
    // An animated piece: the two stills differ.
    expect(still(1).sha256).not.toBe(still(5).sha256);
    expect(rows.find((r) => r.kind === 'contact-sheet')!.durationMs).toBeGreaterThanOrEqual(
      Math.max(...REALTIME_CAPTURE_PLAN.sheetTimesMs),
    );
  }, 60_000);

  it('keeps a piece that tries the network from reaching anything', async () => {
    renderHits.length = 0;
    const outputId = await server.addOutput(networkProbePage(outside.origin));
    expect(await worker.runOnce()).toBe('done');
    expect(outside.hits, 'a request reached the outside host').toEqual([]);
    expect(renderHits).toHaveLength(1);
    const rows = capturesOf(outputId);
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      copyFileSync(
        path.join(server.dataDir, row.path),
        path.join(SHOTS, `probe-${path.basename(row.path)}`),
      );
    }
  }, 60_000);

  it('goes idle when every output is captured', async () => {
    expect(await worker.runOnce()).toBe('idle');
  });
});
