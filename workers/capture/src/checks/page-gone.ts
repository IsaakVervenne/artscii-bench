// Chromium's word that a run's page went away, for every run of a check job: the input runs and the main and
// portrait runs. One signal, read the same way everywhere: the renderer crashed (`page.on('crash')` on the
// run's first page, from the moment it exists), or its tab closed once it had loaded without the worker asking.
// Only that signal makes a failed run the piece's fault; any other error stays the worker's and fails the job.
import type { BrowserContext, Page } from 'playwright-core';
import type { PageGone } from './input-run.ts';

export interface PageGoneWatch {
  /** In openOutput's `prepare`, before the run's page exists: watches the first page for a renderer crash. */
  prepare(context: BrowserContext): void;
  /**
   * Once the page has loaded: watches it for a close the worker did not cause. A close during the load fails the
   * navigation, which stays a worker error.
   */
  loaded(page: Page): void;
  /** The worker is about to close the run itself; a close from here on is not a signal. */
  closing(): void;
}

export function watchPageGone(onGone: (how: PageGone) => void): PageGoneWatch {
  let closing = false;
  return {
    prepare(context) {
      // openOutput makes the run's page right after `prepare`, so the first page is the run's; later ones are
      // popups, which openOutput closes at once.
      let first = true;
      context.on('page', (p) => {
        if (!first) return;
        first = false;
        p.on('crash', () => onGone('crashed'));
      });
    },
    loaded(page) {
      page.on('close', () => {
        if (!closing) onGone('closed');
      });
      // It may have gone between the load event and the listener.
      if (page.isClosed() && !closing) onGone('closed');
    },
    closing() {
      closing = true;
    },
  };
}

/** When Chromium said the page went away, as `performance.now()`. */
export interface GoneAt {
  how: PageGone;
  at: number;
}

export interface PageGoneTracker {
  watch: PageGoneWatch;
  /** Settles with the first signal; never rejects. */
  signal: Promise<GoneAt>;
  gone(): GoneAt | null;
  /**
   * After an error from the run: the signal if Chromium gives it within `waitMs` (CRASH_SIGNAL_WAIT_MS), else the error is rethrown as the
   * worker's. Playwright fails the page's pending calls and emits `crash` from the same step, so the two can reach
   * the worker in either order.
   */
  explain(error: unknown): Promise<GoneAt>;
}

/** A watch whose first signal is kept, for the main and portrait runs, which have no budget of their own. */
export function trackPageGone(waitMs: number): PageGoneTracker {
  let gone: GoneAt | null = null;
  let resolve: (g: GoneAt) => void = () => undefined;
  const signal = new Promise<GoneAt>((r) => {
    resolve = r;
  });
  const watch = watchPageGone((how) => {
    // The first signal wins: a crashed page that is closed afterwards stays a crash.
    if (gone) return;
    gone = { how, at: performance.now() };
    resolve(gone);
  });
  return {
    watch,
    signal,
    gone: () => gone,
    async explain(error) {
      if (gone) return gone;
      let timer: NodeJS.Timeout | undefined;
      const none = new Promise<null>((r) => {
        timer = setTimeout(() => r(null), waitMs);
      });
      const got = await Promise.race([signal, none]);
      clearTimeout(timer);
      if (!got) throw error;
      return got;
    },
  };
}

/**
 * Runs `close` and says whether it hung past `graceMs`: then the browser should be thrown away once the job is done.
 * Only the close is waited for, never what was still running on the page.
 */
export async function closeWithin(
  close: () => Promise<unknown>,
  graceMs: number,
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const grace = new Promise<'stuck'>((r) => {
    timer = setTimeout(() => r('stuck'), graceMs);
  });
  const done = close().then(
    () => 'closed' as const,
    () => 'closed' as const,
  );
  const how = await Promise.race([done, grace]);
  // A close that finished in time must not leave the grace timer holding the event loop.
  clearTimeout(timer);
  return how === 'stuck';
}
