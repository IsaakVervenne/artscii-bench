// End to end in a real Chromium with the real ffmpeg: an output stored by a manual run, the real render listener
// with ADR 0002's headers, the export API over HTTP and the capture worker from workers/capture. Needs Playwright's
// Chromium (`npx playwright-core install chromium-headless-shell` once) and the ffmpeg @ffmpeg-installer ships.
// Copies of the clips land in test-results/exports/ (ignored) so a reviewer can look at them.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CaptureClient } from '@artscii/capture/client';
import { createExportClient } from '@artscii/capture/encode/client';
import { findFfmpeg } from '@artscii/capture/encode/ffmpeg';
import { sweepExportDirs } from '@artscii/capture/encode/index';
import { launchCaptureBrowser } from '@artscii/capture/harness/browser';
import { BROWSER_CLOSE_HOOK_MS, closeBrowser } from '@artscii/capture/harness/close-browser';
import { networkProbePage, startRecorder } from '@artscii/capture/harness/test-pages';
import { createCaptureWorker, type CaptureWorker } from '@artscii/capture/worker';
import { STATE_CHANGE_HEADERS } from '@artscii/shared/security';
import {
  CLIP_SPECS,
  outputExportApiPath,
  outputExportJobsApiPath,
  readClipHeader,
  type ExportView,
} from '@artscii/shared/exports';
import { captureTestServer, type CaptureTestServer } from '../captures/test-helpers.ts';
import { REPO_ROOT } from '../config.ts';
import { createStoredOutputResolver } from '../outputs/resolver.ts';
import { buildRenderApp } from '../render/render-app.ts';
import { exportRoutes } from './routes.ts';
import { createExportStore } from './store.ts';

const CLIPS = path.join(REPO_ROOT, 'test-results', 'exports');
/** Frames go to disk here, as the worker's tmpDir does, not to a RAM-backed /tmp. */
const FRAMES = path.join(REPO_ROOT, 'test-results', 'export-frames');

/** Coloured characters in a wave that fills any viewport, so a clip shows whether the frame was fitted. */
const ASCII_WAVE = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>wave</title>
<style>html,body{margin:0;height:100%;background:#05050a;overflow:hidden}canvas{display:block}</style></head>
<body><canvas id="c"></canvas>
<script>
const c = document.getElementById('c'), ctx = c.getContext('2d');
const ramp = ' .:-=+*#%@';
function size() { c.width = innerWidth; c.height = innerHeight; }
addEventListener('resize', size); size();
function draw(t) {
  const cell = Math.max(10, Math.round(Math.min(c.width, c.height) / 40));
  ctx.fillStyle = '#05050a'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.font = 'bold ' + cell + 'px monospace'; ctx.textBaseline = 'top';
  for (let y = 0; y * cell < c.height; y++) for (let x = 0; x * cell * 0.6 < c.width; x++) {
    const v = (Math.sin(x * 0.2 + t / 400) + Math.cos(y * 0.25 - t / 600) + 2) / 4;
    ctx.fillStyle = 'hsl(' + Math.round((x * 4 + y * 3 + t / 20) % 360) + ',80%,60%)';
    ctx.fillText(ramp[Math.floor(v * (ramp.length - 1))], x * cell * 0.6, y * cell);
  }
  requestAnimationFrame(draw);
}
requestAnimationFrame(draw);
</script></body></html>`;

const noCaptures: CaptureClient = {
  claim: async () => null,
  heartbeat: async () => ({ ok: true }),
  complete: async () => ({ ok: true }),
  fail: async () => ({ ok: true }),
};

// Recording and encoding run in real time; on a loaded machine one test has hit its timeout. CI gets a second try.
describe('export worker end to end', { retry: process.env.CI ? 1 : 0 }, () => {
  let server: CaptureTestServer;
  let render: FastifyInstance;
  let browser: Browser;
  let worker: CaptureWorker;
  let outside: Awaited<ReturnType<typeof startRecorder>>;
  const renderHits: string[] = [];
  const done: { frames?: Record<string, number>; frameBytes?: Record<string, number> }[] = [];

  beforeAll(async () => {
    // The worker's entry point sweeps job folders a killed worker left behind; this test builds the worker without
    // it, so a test run killed mid-export would otherwise fail the folder check below on every later run.
    await sweepExportDirs(FRAMES);
    outside = await startRecorder();
    server = await captureTestServer({ renderOrigin: 'http://render.invalid:8788' });
    const resolver = createStoredOutputResolver(server.db, server.dataDir);
    exportRoutes(server.app, {
      store: createExportStore({
        db: server.db,
        dataDir: server.dataDir,
        queue: server.queue,
        signer: server.signer,
        resolver,
        renderOrigin: 'http://render.invalid:8788',
      }),
    });
    render = buildRenderApp({
      signer: server.signer,
      resolver,
      appOrigins: ['http://localhost:5173'],
    });
    render.addHook('onRequest', async (req) => {
      renderHits.push(req.url);
    });
    const renderOrigin = await render.listen({ host: '127.0.0.1', port: 0 });
    const serverUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await launchCaptureBrowser(renderOrigin);
    const ffmpeg = findFfmpeg();
    if (!ffmpeg) throw new Error('ffmpeg not found; run npm ci');
    worker = createCaptureWorker({
      client: noCaptures,
      exports: { client: createExportClient(serverUrl), ffmpeg: ffmpeg.path, tmpRoot: FRAMES },
      workerId: 'export-test',
      renderOrigin,
      pollMs: 100,
      log: {
        info: (m, d) => {
          if (m === 'export done') done.push(d as (typeof done)[number]);
        },
        warn: (m, d) => console.warn(m, d),
      },
      launch: async () => browser,
    });
    rmSync(CLIPS, { recursive: true, force: true });
    mkdirSync(CLIPS, { recursive: true });
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
    await closeBrowser(browser);
    await render?.close();
    await outside?.close();
    await server?.cleanup();
  }, BROWSER_CLOSE_HOOK_MS);

  async function exportOf(
    html: string,
    titleCard: boolean,
    durationS: number,
  ): Promise<ExportView> {
    const outputId = await server.addOutput(html);
    const res = await server.app.inject({
      method: 'POST',
      url: outputExportJobsApiPath(outputId),
      headers: STATE_CHANGE_HEADERS,
      payload: { kinds: ['gif', 'mp4', 'tiktok'], durationS, titleCard },
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(await worker.runOnce()).toBe('done');
    return (
      await server.app.inject({ method: 'GET', url: outputExportApiPath(outputId) })
    ).json<ExportView>();
  }

  it('records a piece that tries every way out, and nothing gets out', async () => {
    renderHits.length = 0;
    const view = await exportOf(networkProbePage(outside.origin), false, 2);
    expect(outside.hits).toEqual([]);
    // One load per recording (landscape, portrait), each on its signed URL.
    expect(renderHits).toHaveLength(2);
    for (const hit of renderHits) expect(hit).toMatch(/^\/o\/[0-9A-Z]{26}\/\?exp=\d+&sig=/);
    expect(view.jobs[0]!.status).toBe('done');
    expect(view.clips.map((c) => c.kind).sort()).toEqual(['gif', 'mp4', 'tiktok']);
  }, 180_000);

  it('makes a GIF, an MP4 and the 9:16 export of the planned size, with a title card', async () => {
    const view = await exportOf(ASCII_WAVE, true, 3);
    expect(view.jobs[0]).toMatchObject({ status: 'done', titleCard: true });
    expect(view.clips).toHaveLength(3);
    for (const clip of view.clips) {
      const spec = CLIP_SPECS[clip.kind];
      const row = server.db
        .prepare('SELECT path FROM capture WHERE id = ?')
        .get(clip.captureId) as {
        path: string;
      };
      const file = path.join(server.dataDir, row.path);
      const header = readClipHeader(readFileSync(file));
      expect(header, clip.kind).toEqual({
        format: spec.format,
        width: spec.width,
        height: spec.height,
      });
      expect(clip).toMatchObject({ clock: 'realtime', titleCard: true, durationMs: 3000 });
      expect(clip.viewport).toBe(clip.kind === 'tiktok' ? '1080x1920' : '1280x720');
      copyFileSync(file, path.join(CLIPS, `wave-${path.basename(file)}`));
    }
    // A requestAnimationFrame piece changes every frame: Chromium hands over far more than one frame a second.
    const frames = done.at(-1)?.frames ?? {};
    expect(frames.landscape).toBeGreaterThan(15);
    expect(frames.portrait).toBeGreaterThan(15);
    console.log('recorded frames in 3 s:', frames, 'bytes:', done.at(-1)?.frameBytes);
    // Every job removes its folder when it ends.
    expect(existsSync(FRAMES) ? readdirSync(FRAMES) : []).toEqual([]);
  }, 180_000);
});
