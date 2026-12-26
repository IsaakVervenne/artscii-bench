// The capture harness against a real Chromium (`npx playwright-core install chromium-headless-shell` once).
// The pages here come from a bare HTTP server with no CSP at all, so whatever stays blocked was blocked by the
// worker's own guard and flags, not by the render origin's headers. apps/server/src/captures/
// capture.browser.test.ts runs the same probe through the real render listener.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CapturePlan } from '@artscii/shared/captures';
import { captureOutput, CaptureTimeout } from '../capture.ts';
import { sheetSize } from '../stills/compose.ts';
import { launchCaptureBrowser } from './browser.ts';
import { BROWSER_CLOSE_HOOK_MS, closeBrowser } from './close-browser.ts';
import { CaptureError, openOutput } from './session.ts';
import {
  ENDLESS_LOOP_PAGE,
  PROBE_PATHS,
  SIDE_CHANNEL_PATHS,
  networkProbePage,
  sideChannelProbePage,
  startRecorder,
} from './test-pages.ts';

const SHORT_PLAN: CapturePlan = {
  viewport: { width: 640, height: 360 },
  stillTimesMs: [1000],
  sheetTimesMs: [250, 500, 750, 1000],
  sheetColumns: 2,
  tile: { width: 160, height: 90 },
  thumbTimeMs: 1000,
  timeoutMs: 15_000,
};

function pngSize(png: Buffer): { width: number; height: number } {
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

describe('capture harness in Chromium', () => {
  let browser: Browser;
  let outside: Awaited<ReturnType<typeof startRecorder>>;
  let bare: http.Server;
  let bareOrigin: string;
  const bareHits: string[] = [];

  beforeAll(async () => {
    outside = await startRecorder();
    const pages: Record<string, string> = {
      '/o/probe/': networkProbePage(outside.origin),
      '/o/loop/': ENDLESS_LOOP_PAGE,
      '/o/side/': sideChannelProbePage(outside.origin),
    };
    // A render origin that redirects: the guard must not follow a redirect off the signed URL.
    const redirects: Record<string, string> = {
      '/o/redirect-out/': `${outside.origin}/redirected`,
      '/o/redirect-in/': '/o/probe/',
    };
    bare = http.createServer((req, res) => {
      bareHits.push(req.url ?? '');
      const target = redirects[new URL(req.url ?? '/', 'http://x').pathname];
      if (target) {
        res.writeHead(302, { location: target });
        res.end();
        return;
      }
      const page = pages[new URL(req.url ?? '/', 'http://x').pathname];
      res.writeHead(page ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page ?? 'not found');
    });
    await new Promise<void>((resolve) => bare.listen(0, '127.0.0.1', resolve));
    bareOrigin = `http://127.0.0.1:${(bare.address() as AddressInfo).port}`;
    browser = await launchCaptureBrowser(bareOrigin);
  }, 60_000);

  afterAll(async () => {
    await closeBrowser(browser);
    await outside?.close();
    await new Promise((resolve) => bare?.close(resolve));
  }, BROWSER_CLOSE_HOOK_MS);

  it('lets only the render URL through, even without a CSP', async () => {
    bareHits.length = 0;
    outside.hits.length = 0;
    const url = `${bareOrigin}/o/probe/?exp=1&sig=x`;
    const session = await openOutput(browser, url, {
      viewport: SHORT_PLAN.viewport,
      timeoutMs: 10_000,
    });
    try {
      // Long enough for the probes and the self navigation at 200 ms.
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(outside.hits, 'a request reached the outside host').toEqual([]);
      // The document, once; the same-origin fetch of another path never arrived.
      expect(bareHits).toEqual(['/o/probe/?exp=1&sig=x']);

      const blocked = session.network.blocked.map((b) => b.url);
      for (const p of PROBE_PATHS) expect(blocked, p).toContain(`${outside.origin}${p}`);
      expect(blocked).toContain(`${outside.origin.replace('http', 'ws')}/ws`);
      expect(blocked).toContain(`${bareOrigin}/o/probe/other`);
      // The self navigation was aborted, so the piece is still the page.
      expect(await session.page.title()).toBe('network probe');
      expect(session.page.url()).toBe(url);
    } finally {
      await session.close();
    }
  });

  it('blocks CSS, font, prefetch, worker, srcdoc, service worker, popup, form and refresh requests', async () => {
    bareHits.length = 0;
    outside.hits.length = 0;
    const url = `${bareOrigin}/o/side/?exp=1&sig=x`;
    const session = await openOutput(browser, url, {
      viewport: SHORT_PLAN.viewport,
      timeoutMs: 10_000,
    });
    try {
      // Past the meta refresh at load and the form post at 300 ms.
      await new Promise((resolve) => setTimeout(resolve, 2000));
      expect(outside.hits, 'a request reached the outside host').toEqual([]);
      // The service worker script never arrived either.
      expect(bareHits).toEqual(['/o/side/?exp=1&sig=x']);
      const blocked = session.network.blocked.map((b) => b.url);
      for (const p of SIDE_CHANNEL_PATHS) expect(blocked, p).toContain(`${outside.origin}${p}`);
      expect(blocked).toContain(`${outside.origin}/refresh`);
      expect(await session.page.title()).toBe('side channel probe');
      expect(session.page.url()).toBe(url);
      // The popup was closed; only the piece is left.
      expect(session.context.pages()).toEqual([session.page]);
    } finally {
      await session.close();
    }
  });

  it('refuses a document that came through a redirect, outside or to another path', async () => {
    for (const from of ['/o/redirect-out/', '/o/redirect-in/']) {
      bareHits.length = 0;
      outside.hits.length = 0;
      const error = await openOutput(browser, `${bareOrigin}${from}`, {
        viewport: SHORT_PLAN.viewport,
        timeoutMs: 10_000,
      }).catch((e: unknown) => e);
      expect(error, from).toBeInstanceOf(CaptureError);
      expect((error as CaptureError).retry, from).toBe(false);
      expect((error as Error).message, from).toMatch(/redirected/);
      // Playwright does not route redirect hops, so the redirected request itself goes out; only a render
      // listener that redirects can cause that, and it never does. Nothing else may follow it.
      expect(
        outside.hits.filter((h) => h !== 'GET /redirected'),
        from,
      ).toEqual([]);
    }
    expect(browser.contexts()).toEqual([]);
  });

  it('takes stills, a thumbnail and a contact sheet of the planned sizes', async () => {
    const result = await captureOutput(browser, `${bareOrigin}/o/probe/`, SHORT_PLAN);
    const byKind = (kind: string) => result.files.filter((f) => f.kind === kind);
    const size = (b64: string) => pngSize(Buffer.from(b64, 'base64'));
    expect(byKind('still').map((f) => f.plannedMs)).toEqual([1000]);
    expect(size(byKind('still')[0]!.pngBase64)).toEqual(SHORT_PLAN.viewport);
    expect(byKind('still')[0]!.atMs).toBeGreaterThanOrEqual(1000);
    expect(size(byKind('thumb')[0]!.pngBase64)).toEqual(SHORT_PLAN.tile);
    expect(size(byKind('contact-sheet')[0]!.pngBase64)).toEqual(sheetSize(SHORT_PLAN));
    expect(result.blockedCount).toBeGreaterThanOrEqual(PROBE_PATHS.length);
    expect(outside.hits).toEqual([]);
  }, 30_000);

  it('stops a piece that never yields at the deadline, and the browser keeps working', async () => {
    const started = Date.now();
    const error = await captureOutput(browser, `${bareOrigin}/o/loop/`, {
      ...SHORT_PLAN,
      timeoutMs: 2000,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CaptureTimeout);
    expect((error as CaptureTimeout).retry).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000 + 6000);
    // The next job in the same browser still runs.
    const result = await captureOutput(browser, `${bareOrigin}/o/probe/`, SHORT_PLAN);
    expect(result.files).toHaveLength(3);
  }, 30_000);

  it('fails for good when the render listener has no such output', async () => {
    const error = await captureOutput(browser, `${bareOrigin}/o/missing/`, SHORT_PLAN).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(CaptureError);
    expect((error as CaptureError).retry).toBe(false);
    expect((error as Error).message).toMatch(/no such output/);
  });
});
