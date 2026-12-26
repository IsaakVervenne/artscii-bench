// Runs the renderer against a real Chromium through Playwright: the CSP, the iframe sandbox and the shim
// only mean something in a browser. Needs Playwright's Chromium for playwright-core's version
// (`npx playwright-core install chromium-headless-shell` once per machine). Browser-side code is passed
// as strings: the server's tsconfig has no DOM types, and should not get them for one test file.
import { mkdirSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { chromium, type Browser, type Frame, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BROWSER_CLOSE_HOOK_MS, closeBrowser } from '@artscii/capture/harness/close-browser';
import { OUTPUT_IFRAME_SANDBOX } from '@artscii/shared/render';
import { REPO_ROOT } from '../config.ts';
import { FIXTURE_OUTPUTS } from './fixtures.ts';
import { buildRenderApp } from './render-app.ts';
import { createMapResolver } from './resolver.ts';
import { createSigner } from './signing.ts';

const SCREENSHOT_DIR = path.join(REPO_ROOT, 'test-results', 'render');

interface Probe {
  name: string;
  outcome: 'blocked' | 'allowed' | 'attempted' | 'known' | 'skipped';
  detail: string;
}
interface HostileReport {
  type: 'artscii-hostile-report';
  compatMode: string;
  origin: string;
  probes: Probe[];
}

/** An HTTP server that answers everything with 200 and remembers what it was asked. */
async function startRecorder(
  handler?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean,
): Promise<{ server: http.Server; origin: string; hits: string[] }> {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    if (handler?.(req, res)) return;
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' });
    res.end('recorded');
  });
  // A WebSocket handshake arrives as an upgrade; count it, then hang up.
  server.on('upgrade', (req, socket) => {
    hits.push(`UPGRADE ${req.url}`);
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, origin: `http://127.0.0.1:${port}`, hits };
}

function parentPage(src: string): string {
  return `<!DOCTYPE html><html><head><title>ArtSCII test parent</title>
<script>window.reports = []; addEventListener('message', (e) => window.reports.push(e.data));</script>
</head><body style="margin:0;background:#222">
<iframe id="output" sandbox="${OUTPUT_IFRAME_SANDBOX}" allow="" src="${src.replace(/"/g, '&quot;')}"
  style="width:900px;height:560px;border:0;display:block"></iframe>
</body></html>`;
}

/** Serves the parent page that frames `?src=`, like the app's output view does. */
function parentHandler(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  const url = new URL(req.url ?? '/', 'http://parent.test');
  if (url.pathname !== '/frame') return false;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(parentPage(url.searchParams.get('src') ?? ''));
  return true;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await sleep(50);
  }
  return check();
}

describe('sandboxed renderer in Chromium', () => {
  const signer = createSigner(Buffer.alloc(32, 9), 600);
  const renderHits: string[] = [];
  let browser: Browser;
  let sink: Awaited<ReturnType<typeof startRecorder>>;
  let parent: Awaited<ReturnType<typeof startRecorder>>;
  let outsider: Awaited<ReturnType<typeof startRecorder>>;
  let renderApp: ReturnType<typeof buildRenderApp>;
  let renderOrigin: string;

  beforeAll(async () => {
    sink = await startRecorder();
    parent = await startRecorder(parentHandler);
    outsider = await startRecorder(parentHandler);
    renderApp = buildRenderApp({
      signer,
      resolver: createMapResolver({
        hostile: FIXTURE_OUTPUTS['fixture-hostile'],
        wave: FIXTURE_OUTPUTS['fixture-wave'],
      }),
      // Only the parent's origin may frame outputs; the outsider is a stranger on another port.
      appOrigins: [parent.origin],
    });
    renderApp.addHook('onRequest', async (request) => {
      renderHits.push(request.url);
    });
    renderOrigin = await renderApp.listen({ host: '127.0.0.1', port: 0 });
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
  }, 60_000);

  afterAll(async () => {
    await closeBrowser(browser);
    await renderApp?.close();
    for (const s of [sink, parent, outsider]) s?.server.close();
  }, BROWSER_CLOSE_HOOK_MS);

  function framedUrl(host: string, outputId: string, fragment = ''): string {
    const src = `${renderOrigin}${signer.sign(outputId).path}${fragment}`;
    return `${host}/frame?src=${encodeURIComponent(src)}`;
  }

  async function openParent(url: string): Promise<Page> {
    const page = await browser.newPage({ viewport: { width: 900, height: 560 } });
    await page.goto(url);
    return page;
  }

  async function outputFrame(page: Page, outputId: string): Promise<Frame> {
    const found = await until(
      () => page.frames().some((f) => f.url().includes(`/o/${outputId}/`)),
      10_000,
    );
    expect(found, 'the output frame never loaded').toBe(true);
    return page.frames().find((f) => f.url().includes(`/o/${outputId}/`)) as Frame;
  }

  async function waitForReport(page: Page): Promise<HostileReport> {
    await page.waitForFunction('window.reports.length > 0', null, { timeout: 15_000 });
    return (await page.evaluate('window.reports[0]')) as HostileReport;
  }

  it('blocks what the hostile page tries, and lets only the known self navigation through', async () => {
    sink.hits.length = 0;
    renderHits.length = 0;
    const fragment = `#sink=${encodeURIComponent(sink.origin)}&app=${encodeURIComponent(parent.origin)}&selfnav=1`;
    const parentUrl = framedUrl(parent.origin, 'hostile', fragment);
    const page = await openParent(parentUrl);
    const report = await waitForReport(page);

    expect(report.compatMode).toBe('CSS1Compat');
    expect(report.origin).toBe('null');
    const outcome = Object.fromEntries(report.probes.map((p) => [p.name, p.outcome]));
    const mustBeBlocked = [
      'localStorage',
      'sessionStorage',
      'indexedDB',
      'document.cookie',
      'read parent page',
      'RTCPeerConnection',
      'top navigation',
      'window.open',
      'meta refresh tag',
      'fetch to another host',
      'fetch to the app API',
      'image from another host',
      'WebSocket',
      'EventSource',
      'form submit',
    ];
    for (const name of mustBeBlocked) {
      expect(
        outcome[name],
        `${name}: ${JSON.stringify(report.probes.find((p) => p.name === name))}`,
      ).toBe('blocked');
    }
    // Known gaps, as ADR 0002 lists them: the shim is a hurdle that a fresh realm undoes, DNS prefetch
    // cannot be observed here, and self navigation is checked against the sink below.
    expect(outcome['DNS prefetch link']).toBe('known');
    expect(outcome['self navigation']).toBe('known');
    expect(['blocked', 'allowed']).toContain(outcome['RTCPeerConnection via a fresh realm']);

    // Self navigation is the one leak CSP cannot stop: it must reach the sink, and nothing else may.
    const selfNavigated = await until(
      () => sink.hits.some((h) => h.includes('leak=self-navigation')),
      5_000,
    );
    expect(
      selfNavigated,
      'self navigation did not reach the sink; update ADR 0002 if browsers now block it',
    ).toBe(true);
    // Give the stripped meta refresh (1 s delay) time to fire if it had survived.
    await sleep(1_500);
    expect(sink.hits.filter((h) => !h.includes('leak=self-navigation'))).toEqual([]);
    expect(renderHits.filter((h) => h.includes('leak='))).toEqual([]);
    // Top navigation was refused: the parent is still where it was.
    expect(page.url()).toBe(parentUrl);
    await page.close();
  }, 40_000);

  it('shows the hostile report in the frame (screenshot)', async () => {
    const fragment = `#sink=${encodeURIComponent(sink.origin)}&app=${encodeURIComponent(parent.origin)}`;
    const page = await openParent(framedUrl(parent.origin, 'hostile', fragment));
    const report = await waitForReport(page);
    expect(report.probes.filter((p) => p.outcome === 'allowed').map((p) => p.name)).toEqual(
      report.probes.some(
        (p) => p.name === 'RTCPeerConnection via a fresh realm' && p.outcome === 'allowed',
      )
        ? ['RTCPeerConnection via a fresh realm']
        : [],
    );
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'hostile.png') });
    await page.close();
  }, 30_000);

  it('renders a standards-mode piece in the sandboxed iframe with the shim applied', async () => {
    const page = await openParent(framedUrl(parent.origin, 'wave'));
    const frame = await outputFrame(page, 'wave');
    await frame.waitForSelector('canvas');
    expect(await frame.evaluate('document.compatMode')).toBe('CSS1Compat');
    expect(await frame.evaluate('document.doctype && document.doctype.name')).toBe('html');
    expect(await frame.evaluate('typeof RTCPeerConnection')).toBe('undefined');
    expect(await frame.evaluate('self.origin')).toBe('null');
    // The shim script removed itself, so the piece sees only its own markup.
    expect(await frame.evaluate('document.scripts.length')).toBe(1);
    await sleep(1_000);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'wave.png') });
    await page.close();
  }, 30_000);

  it('refuses to be framed by an origin outside APP_ORIGINS', async () => {
    const fragment = `#sink=${encodeURIComponent(sink.origin)}`;
    const page = await openParent(framedUrl(outsider.origin, 'hostile', fragment));
    await sleep(3_000);
    expect(await page.evaluate('window.reports.length')).toBe(0);
    await page.close();
  }, 30_000);

  it('keeps the sandbox when the signed URL is opened directly', async () => {
    const page = await browser.newPage();
    const res = await page.goto(`${renderOrigin}${signer.sign('wave').path}`);
    expect(res?.status()).toBe(200);
    expect(await page.evaluate('self.origin')).toBe('null');
    const storage = await page.evaluate(
      '(() => { try { return String(localStorage.length); } catch (e) { return e.name; } })()',
    );
    expect(storage).toBe('SecurityError');
    await page.close();
  }, 30_000);

  it('shows the reload hint for an expired link', async () => {
    const page = await browser.newPage();
    const expired = signer.sign('wave', Date.now() - 3_600_000).path;
    const res = await page.goto(`${renderOrigin}${expired}`);
    expect(res?.status()).toBe(403);
    expect(await page.textContent('body')).toBe(
      'This render link has expired. Reload the page to get a new one.',
    );
    await page.close();
  }, 30_000);
});
