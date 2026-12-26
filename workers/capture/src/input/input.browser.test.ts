// The input driver against a page that tries to get in its way, in a real Chromium behind the harness's guard: the
// page breaks the DOM query methods and hides its file input, and still gets the sample, as trusted events. Only
// the test reads the page's log; the worker never evaluates anything in it for input.
import { statSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchCaptureBrowser } from '../harness/browser.ts';
import { BROWSER_CLOSE_HOOK_MS, closeBrowser } from '../harness/close-browser.ts';
import { openOutput, type OutputSession } from '../harness/session.ts';
import { feedSample, findFileInputs } from './file-input.ts';
import { driveSegment } from './pointer.ts';
import { samplePath } from './samples.ts';

const PAGE = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>input probe</title></head>
<body style="margin:0;background:#000">
<div id="host"></div>
<input id="f" type="FILE" accept="image/*" style="display:none">
<script>
const log = { changes: [], moves: 0, untrustedMoves: 0, clicks: [] };
window.inputLog = log;
document.getElementById('f').addEventListener('change', (e) => {
  const file = e.target.files[0];
  log.changes.push({ trusted: e.isTrusted, name: file.name, size: file.size, type: file.type });
});
addEventListener('pointermove', (e) => { if (e.isTrusted) log.moves += 1; else log.untrustedMoves += 1; });
addEventListener('click', (e) => log.clicks.push({ trusted: e.isTrusted, x: e.clientX, y: e.clientY }));
// A shadow root's input is out of reach: the media prompts ask for a plain file input.
document.getElementById('host').attachShadow({ mode: 'closed' }).innerHTML = '<input type="file">';
for (const proto of [Document.prototype, Element.prototype, DocumentFragment.prototype]) {
  for (const name of ['querySelector', 'querySelectorAll', 'getElementsByTagName']) {
    Object.defineProperty(proto, name, { value: () => { throw new Error('no queries here'); } });
  }
}
</script></body></html>`;

const PROBE = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>pointer probe</title></head>
<body style="margin:0;background:#000"><script>
window.moves = [];
addEventListener('pointermove', (e) => window.moves.push({ trusted: e.isTrusted, x: e.clientX, y: e.clientY,
  mx: e.movementX, my: e.movementY, type: e.pointerType }));
</script></body></html>`;

describe('input driver in Chromium', () => {
  let browser: Browser;
  let server: http.Server;
  let origin: string;
  const hits: string[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/o/probe/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(PROBE);
        return;
      }
      hits.push(req.url ?? '');
      res.writeHead(req.url === '/o/input/' ? 200 : 404, {
        'content-type': 'text/html; charset=utf-8',
      });
      res.end(req.url === '/o/input/' ? PAGE : 'not found');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await launchCaptureBrowser(origin);
  }, 60_000);

  afterAll(async () => {
    await closeBrowser(browser);
    await new Promise((resolve) => server?.close(resolve));
  }, BROWSER_CLOSE_HOOK_MS);

  it('feeds both samples and drives the pointer with trusted events', async () => {
    const viewport = { width: 640, height: 360 };
    const session: OutputSession = await openOutput(browser, `${origin}/o/input/`, {
      viewport,
      timeoutMs: 10_000,
    });
    try {
      const { page } = session;
      const log = () =>
        page.evaluate(
          () =>
            (globalThis as unknown as { inputLog: Record<string, unknown> }).inputLog as {
              changes: { trusted: boolean; name: string; size: number; type: string }[];
              moves: number;
              untrustedMoves: number;
              clicks: { trusted: boolean; x: number; y: number }[];
            },
        );
      const cdp = await session.context.newCDPSession(page);
      const inputs = await findFileInputs(cdp);
      expect(inputs).toHaveLength(1);
      expect(inputs[0]!.accept).toBe('image/*');

      await feedSample(cdp, inputs[0]!, 'image');
      await feedSample(cdp, inputs[0]!, 'video');
      await expect.poll(async () => (await log()).changes.length).toBe(2);
      expect((await log()).changes).toEqual([
        {
          trusted: true,
          name: 'scene-still.png',
          size: statSync(samplePath('image')).size,
          type: 'image/png',
        },
        {
          trusted: true,
          name: 'scene-clip.webm',
          size: statSync(samplePath('video')).size,
          type: 'video/webm',
        },
      ]);

      const report = await driveSegment(page, viewport, 0, performance.now() + 400);
      expect(report.moves).toBeGreaterThan(5);
      await expect.poll(async () => (await log()).clicks.length).toBe(1);
      const after = await log();
      expect(after.untrustedMoves).toBe(0);
      // Chromium may coalesce moves within a frame, so the page can count fewer than were sent.
      expect(after.moves).toBeGreaterThan(0);
      expect(after.clicks[0]).toEqual({ trusted: true, ...report.clicked });
      // The document, nothing else: neither the files nor the pointer go over the network.
      expect(hits).toEqual(['/o/input/']);
    } finally {
      await session.close();
    }
  }, 30_000);

  // Relied on by its hang-on-pointer fixture: on Linux, Chromium gives every page one trusted
  // pointer event at (0, 0) with no movement right after load, with no input at all. The idle run sees it as well as
  // the input runs, so a piece that reacts to any pointermove reacts in the idle run too. On Windows it sends none,
  // not even after 3 s. Either way no move that moves arrives without input, which is what the fixtures
  // and the idle run rely on.
  it('sends at most one trusted pointermove at (0, 0) without movement after load, with no input', async () => {
    const session = await openOutput(browser, `${origin}/o/probe/`, {
      viewport: { width: 640, height: 360 },
      timeoutMs: 10_000,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const moves = await session.page.evaluate(
        () => (globalThis as unknown as { moves: unknown[] }).moves,
      );
      const atOrigin = { trusted: true, x: 0, y: 0, mx: 0, my: 0, type: 'mouse' };
      expect(moves).toEqual(process.platform === 'win32' ? [] : [atOrigin]);
    } finally {
      await session.close();
    }
  }, 30_000);
});
