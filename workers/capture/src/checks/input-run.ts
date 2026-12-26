// What the input checks share: one more run of the piece, opened by collect.ts behind the same guard and
// with the same init script as the main run, and the real-time clock both follow.
import type { BrowserContext, Page } from 'playwright-core';
import type { Still } from './evidence.ts';
import { decodePng } from './pixels.ts';

export interface InputRun {
  page: Page;
  context: BrowserContext;
  /** `performance.now()` in Node when the page's load event had fired. */
  loadedAt: number;
  /** Exceptions Chromium reported in this run so far. */
  exceptions(): number;
  /**
   * The collection is about to send input (the first pointer move, the sample set on the file input): a crash from
   * here on happened under input, one before it while the piece ran by itself.
   */
  inputSent(): void;
  close(): Promise<void>;
}

/** Opens the piece once more; throws a CaptureError when it does not load. */
export type OpenInputRun = () => Promise<InputRun>;

/**
 * How Chromium said the run's page went away: its renderer crashed (`page.on('crash')`), or its tab closed
 * without the worker asking (a `close` event the worker's own close did not cause). Only these signals make a failed
 * input run the piece's fault; any other error is the worker's. A piece cannot close its own tab: Chromium refuses
 * `window.close()` for a window no script opened, and the worker opens its pages over the DevTools protocol.
 */
export type PageGone = 'crashed' | 'closed';

/** What the budget (input-budget.ts) hands the code that opens an input run. */
export interface InputRunHooks {
  /** Gets each context as soon as it exists, so the budget can close it mid-load. */
  onContext(context: BrowserContext): void;
  /** Chromium reported the run's page gone. */
  onGone(how: PageGone): void;
  /** The collection called `inputSent()` on the run. */
  onInput(): void;
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until a `performance.now()` time. */
export async function until(at: number): Promise<void> {
  while (performance.now() < at) await sleep(Math.max(1, at - performance.now()));
}

/** A still at `plannedMs` after the load event, or as soon after as the page lets the screenshot through. */
export async function stillAt(run: InputRun, plannedMs: number): Promise<Still> {
  await until(run.loadedAt + plannedMs);
  return stillNow(run, plannedMs);
}

/** A still now, recorded under the time it was planned for. */
export async function stillNow(run: InputRun, plannedMs: number): Promise<Still> {
  const atMs = Math.floor(performance.now() - run.loadedAt);
  const png = await run.page.screenshot({ type: 'png' });
  return { plannedMs, atMs, image: decodePng(png) };
}
