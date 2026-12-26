// Fullscreen around the output frame in Chromium: the parent page puts the frame's wrapper in fullscreen,
// the piece keeps its pointer and touch input there, and the iframe never gets a fullscreen permission. The page
// is ./output-frame-fixture, built with the app's own Vite config; the piece comes from a second origin, as the
// render listener's does. Needs Playwright's Chromium (`npx playwright-core install chromium-headless-shell`).
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Frame,
  type Page,
} from 'playwright-core';
import { build } from 'vite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BROWSER_CLOSE_HOOK_MS, closeBrowser } from '@artscii/capture/harness/close-browser';
import { OUTPUT_IFRAME_SANDBOX } from '@artscii/shared/render';
import { CONTROLS_HIDE_MS } from './OutputFrame.tsx';

const WEB_ROOT = path.resolve(import.meta.dirname, '../..');
const FIXTURE = 'src/components/output-frame-fixture/index.html';
const VIEWPORT = { width: 1200, height: 800 };

// A piece that records every pointer press it gets, so the test can tell that input reached it.
const PIECE = `<!doctype html><html><head><style>html,body{margin:0;height:100%;background:#fff}</style></head>
<body><script>
window.hits = [];
addEventListener('pointerdown', (e) => window.hits.push(e.pointerType));
</script></body></html>`;

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

/** The built fixture on `localhost`, the piece on `127.0.0.1`: two origins on one port. */
function serve(dist: string): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture.test');
    if (url.pathname.startsWith('/piece/')) {
      res.writeHead(200, { 'content-type': TYPES['.html']! }).end(PIECE);
      return;
    }
    const file = path.join(dist, url.pathname);
    if (!file.startsWith(dist)) {
      res.writeHead(404).end();
      return;
    }
    readFile(file).then(
      (data) =>
        res
          .writeHead(200, {
            'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream',
          })
          .end(data),
      () => res.writeHead(404).end(),
    );
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

let dist: string;
let server: http.Server;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let appUrl: string;
let pieceOrigin: string;
let renderUrls = 0;

beforeAll(async () => {
  dist = mkdtempSync(path.join(os.tmpdir(), 'artscii-output-frame-'));
  await build({
    root: WEB_ROOT,
    configFile: path.join(WEB_ROOT, 'vite.config.ts'),
    logLevel: 'warn',
    build: {
      outDir: dist,
      emptyOutDir: true,
      rollupOptions: { input: path.join(WEB_ROOT, FIXTURE) },
    },
  });
  server = await serve(dist);
  const { port } = server.address() as AddressInfo;
  appUrl = `http://localhost:${port}/${FIXTURE}`;
  pieceOrigin = `http://127.0.0.1:${port}`;
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
  await closeBrowser(browser);
  server?.close();
  if (dist) rmSync(dist, { recursive: true, force: true });
}, BROWSER_CLOSE_HOOK_MS);

beforeEach(async () => {
  await context?.close();
  context = await browser.newContext({ viewport: VIEWPORT, hasTouch: true });
  page = await context.newPage();
  // Each render URL is new, as the API mints them, so a reload shows up as a new frame.
  await page.route('**/api/render-url/fixture-piece', (route) => {
    renderUrls += 1;
    return route.fulfill({
      json: {
        url: `${pieceOrigin}/piece/${renderUrls}/`,
        expiresAt: '2099-01-01T00:00:00.000Z',
      },
    });
  });
});

async function open(theme = 'plain'): Promise<Frame> {
  await page.goto(`${appUrl}?theme=${theme}`);
  await page.waitForSelector('iframe.output-frame__iframe');
  return pieceFrame();
}

async function pieceFrame(): Promise<Frame> {
  await expect
    .poll(() => page.frames().find((f) => f.url().startsWith(`${pieceOrigin}/piece/`)))
    .toBeTruthy();
  const frames = page.frames().filter((f) => f.url().startsWith(`${pieceOrigin}/piece/`));
  const frame = frames[frames.length - 1]!;
  await frame.waitForFunction(() => Array.isArray((window as unknown as { hits?: unknown }).hits));
  return frame;
}

const hits = (frame: Frame) =>
  frame.evaluate(() => (window as unknown as { hits: string[] }).hits.slice());

/** Which element is in fullscreen, by class; null when none. */
const fullscreenClass = () => page.evaluate(() => document.fullscreenElement?.className ?? null);

const controlsState = () => page.locator('.output-frame__stage').getAttribute('data-controls');

/**
 * Records every value the page gives the controls from now on. On a busy host a poll misses the 2 s they are shown, or
 * reads the `hidden` from before fullscreen.
 */
const recordControls = () =>
  page.locator('.output-frame__stage').evaluate((stage) => {
    const seen: (string | null)[] = [];
    Object.assign(window, { controlsSeen: seen });
    new MutationObserver(() => seen.push(stage.getAttribute('data-controls'))).observe(stage, {
      attributeFilter: ['data-controls'],
    });
  });
const controlsSeen = () =>
  page.evaluate(() => (window as unknown as { controlsSeen: (string | null)[] }).controlsSeen);

async function enterWithButton() {
  await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
  await expect.poll(fullscreenClass).toBe('output-frame__stage');
}

// Each test opens a page and waits for the controls' 2 s timer at most once.
describe('OutputFrame fullscreen in Chromium', { timeout: 15_000 }, () => {
  it('keeps the iframe sandbox and allow list, with no fullscreen permission', async () => {
    await open();
    const attrs = await page
      .locator('iframe.output-frame__iframe')
      .evaluate((el) => Object.fromEntries([...el.attributes].map((a) => [a.name, a.value])));
    expect(attrs.sandbox).toBe(OUTPUT_IFRAME_SANDBOX);
    expect(attrs.allow).toBe('');
    expect(Object.keys(attrs).filter((name) => /fullscreen/i.test(name))).toEqual([]);
    expect(
      await page.locator('iframe.output-frame__iframe').evaluate((el) =>
        // The frame's feature policy: what the piece itself may ask for.
        (
          el as HTMLIFrameElement & { featurePolicy?: { allowsFeature(f: string): boolean } }
        ).featurePolicy?.allowsFeature('fullscreen'),
      ),
    ).not.toBe(true);
  });

  it('enters with the button, fills the screen in black and leaves the page as it was', async () => {
    await open();
    // The click scrolls the button into view first; measure the page as it is at that moment.
    await page.getByRole('button', { name: 'Fullscreen', exact: true }).scrollIntoViewIfNeeded();
    const before = await page.locator('.output-frame').boundingBox();
    const scrollY = await page.evaluate(() => window.scrollY);
    const src = await page.locator('iframe').getAttribute('src');

    await enterWithButton();
    expect(await page.locator('iframe').boundingBox()).toEqual({
      x: 0,
      y: 0,
      ...VIEWPORT,
    });
    expect(
      await page
        .locator('.output-frame__stage')
        .evaluate((el) => getComputedStyle(el).backgroundColor),
    ).toBe('rgb(0, 0, 0)');
    // The same frame: going fullscreen does not reload the piece.
    expect(await page.locator('iframe').getAttribute('src')).toBe(src);

    await page.getByRole('button', { name: 'Exit fullscreen' }).click();
    await expect.poll(fullscreenClass).toBe(null);
    expect(await page.locator('.output-frame').boundingBox()).toEqual(before);
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollY);
    expect(await page.locator('.output-frame__controls').count()).toBe(0);
    // The overlay's Exit button is gone, so the focus goes back to the button that opened fullscreen.
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Fullscreen');
  });

  it('toggles with f while the frame area has focus, and ignores Ctrl+F', async () => {
    await open();
    await page.locator('.output-frame__stage').focus();
    await page.keyboard.press('Control+f');
    expect(await fullscreenClass()).toBe(null);

    await page.keyboard.press('f');
    await expect.poll(fullscreenClass).toBe('output-frame__stage');
    await page.keyboard.press('f');
    await expect.poll(fullscreenClass).toBe(null);

    // From the caption's buttons too.
    await page.locator('figcaption').getByRole('button', { name: 'Reload' }).focus();
    await page.keyboard.press('f');
    await expect.poll(fullscreenClass).toBe('output-frame__stage');
  });

  // Esc is not tested here: it is the browser window's own key, and headless Chromium ignores it (a press left the
  // page in fullscreen on 2026-12-03). The page does not handle Esc itself; it follows fullscreenchange, which the
  // button test above covers.

  it('passes mouse clicks and touches through to the piece in fullscreen', async () => {
    const frame = await open();
    await enterWithButton();
    await page.mouse.click(VIEWPORT.width / 2, VIEWPORT.height / 2);
    await page.touchscreen.tap(VIEWPORT.width / 3, VIEWPORT.height / 2);
    await expect.poll(() => hits(frame)).toEqual(['mouse', 'touch']);
    // A click into the piece moves the focus into it; the page stays in fullscreen.
    expect(await fullscreenClass()).toBe('output-frame__stage');
  });

  it('hides the controls after about 2 s and shows them again on pointer movement over them', async () => {
    await open();
    await recordControls();
    await enterWithButton();
    await expect.poll(controlsSeen).toContain('shown');
    await page.mouse.move(VIEWPORT.width / 2, VIEWPORT.height / 2);
    await expect
      .poll(controlsState, { timeout: CONTROLS_HIDE_MS + 2000, interval: 200 })
      .toBe('hidden');
    await expect
      .poll(() =>
        page.locator('.output-frame__controls').evaluate((el) => getComputedStyle(el).opacity),
      )
      .toBe('0');

    const box = (await page.locator('.output-frame__controls').boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 3 });
    await expect.poll(controlsState).toBe('shown');
  });

  it('only reveals the hidden controls on a first touch, so a tap cannot exit unseen', async () => {
    await open();
    await recordControls();
    await enterWithButton();
    // Shown first: before fullscreenchange the state is `hidden` too, and a tap then would meet visible controls.
    await expect
      .poll(controlsSeen, { timeout: CONTROLS_HIDE_MS + 5000, interval: 200 })
      .toEqual(['shown', 'hidden']);
    const exit = (await page.getByRole('button', { name: 'Exit fullscreen' }).boundingBox())!;
    const at = [exit.x + exit.width / 2, exit.y + exit.height / 2] as const;

    await page.touchscreen.tap(...at);
    await expect.poll(controlsState).toBe('shown');
    expect(await fullscreenClass()).toBe('output-frame__stage');

    await page.touchscreen.tap(...at);
    await expect.poll(fullscreenClass).toBe(null);
  });

  it('reloads the piece without leaving fullscreen', async () => {
    await open();
    const src = await page.locator('iframe').getAttribute('src');
    await enterWithButton();
    await page.locator('.output-frame__controls').getByRole('button', { name: 'Reload' }).click();
    await expect.poll(() => page.locator('iframe').getAttribute('src')).not.toBe(src);
    expect(await fullscreenClass()).toBe('output-frame__stage');
  });

  it('shows the piece without the theme bezel in fullscreen (Control panel)', async () => {
    await open('panel');
    await enterWithButton();
    expect(await page.locator('iframe').boundingBox()).toEqual({ x: 0, y: 0, ...VIEWPORT });
  });
});
