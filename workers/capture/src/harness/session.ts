import type { Browser, BrowserContext, Page } from 'playwright-core';
import { guardNetwork, type NetworkLog } from './guard.ts';

export class CaptureError extends Error {
  /** True when another attempt could succeed (a 5xx, an expired link); false when the output is at fault. */
  readonly retry: boolean;
  constructor(message: string, retry: boolean, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CaptureError';
    this.retry = retry;
  }
}

export interface OutputSession {
  page: Page;
  context: BrowserContext;
  /** `performance.now()`-style wall time in Node, in ms, when the page's load event had fired. */
  loadedAt: number;
  network: NetworkLog;
  close(): Promise<void>;
}

export interface OpenOptions {
  viewport: { width: number; height: number };
  /** For the navigation alone; 0 leaves it to the caller's deadline (capture.ts). */
  timeoutMs: number;
  /** Called with the context as soon as it exists, so a deadline can close it during the navigation. */
  onContext?: (context: BrowserContext) => void;
  /**
   * Runs after the guard is on and before the page exists, so init scripts and listeners are in place before the
   * piece's first script (the runtime checks). It must not touch routing: the guard is the only route.
   * `network` is the guard's log, so a caller still has the requests when the page crashes before its load event
   * and this function throws.
   */
  prepare?: (context: BrowserContext, network: NetworkLog) => Promise<void>;
}

/**
 * Opens one output in a fresh context: no storage from earlier jobs, service workers blocked, no downloads,
 * no permissions, the network guard on before the first request. The page loads top-level from the render
 * origin, so it gets ADR 0002's headers and its CSP sandbox exactly as in the app; it is never opened from a
 * file or with the app's origin.
 */
export async function openOutput(
  browser: Browser,
  renderUrl: string,
  options: OpenOptions,
): Promise<OutputSession> {
  const context = await browser.newContext({
    viewport: options.viewport,
    deviceScaleFactor: 1,
    serviceWorkers: 'block',
    acceptDownloads: false,
    permissions: [],
    locale: 'en-US',
    timezoneId: 'UTC',
    colorScheme: 'dark',
    reducedMotion: 'no-preference',
  });
  options.onContext?.(context);
  // The job's deadline (capture.ts) is the one timeout; a Playwright timeout firing first would look like a
  // worker fault instead of a piece that hangs.
  context.setDefaultTimeout(0);
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await context.close().catch(() => undefined);
  };
  try {
    const network = await guardNetwork(context, renderUrl);
    await options.prepare?.(context, network);
    const page = await context.newPage();
    // A popup (window.open) gets the same guard; close it so it cannot run alongside the piece.
    context.on('page', (other) => {
      if (other !== page) void other.close().catch(() => undefined);
    });
    const response = await page.goto(renderUrl, { waitUntil: 'load', timeout: options.timeoutMs });
    const loadedAt = performance.now();
    // Playwright routes a navigation's first request only, not its redirect hops, so the guard cannot stop a
    // redirect from the render origin. The render listener never redirects; if one ever does, the page that
    // loaded is not the signed output and is not captured.
    if (
      response &&
      (response.request().redirectedFrom() !== null || response.url() !== new URL(renderUrl).href)
    ) {
      throw new CaptureError(
        `Could not load the output: the render listener redirected to ${response.url()}, which is not the ` +
          'signed render URL. Check RENDER_ORIGIN and any proxy in front of the render listener.',
        false,
      );
    }
    const status = response?.status() ?? 0;
    if (status !== 200) {
      const why =
        status === 403
          ? 'the render link was refused (expired or signed with another key)'
          : status === 404
            ? 'the render listener has no such output'
            : status === 413
              ? 'the output is larger than OUTPUT_MAX_BYTES'
              : `the render listener answered ${status}`;
      // A 403 can be a clock or key mix-up that a fresh claim fixes; a missing or oversized output stays so.
      throw new CaptureError(`Could not load the output: ${why}.`, status === 403 || status >= 500);
    }
    return { page, context, loadedAt, network, close };
  } catch (error) {
    await close();
    throw error;
  }
}
