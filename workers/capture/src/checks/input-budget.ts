// A time budget of its own for each input run. A piece that hangs only once it gets the pointer or a file
// would otherwise stall its input run until the job's deadline, which closes every context and fails the job, so
// the results of every other check in that job were lost too. Now the input run alone is closed when its budget
// runs out, and only its check warns.
//
// The budget is enforced from Node: a timer that closes the run's context, so Chromium tears the page down whatever
// it is doing. The page cannot reach the timer or delay it. A busy loop, a `beforeunload` handler (closing a
// context never runs it), a dialog (the sandbox has no `allow-modals`, and Playwright dismisses one anyway) and an
// input whose `change` handler never returns all end the same way: the context closes at the budget.
//
// A crash is different from a stall: Chromium says so (`page.on('crash')`, or a tab closed without the worker
// asking), and
// every call on the page throws or never returns from then on. That signal, and only that signal, ends the run the
// same way: its check warns with a reason naming the crash, and the other checks keep their results. Any other
// error from the collection is still the worker's and fails the job, so worker bugs stay visible.
import type { BrowserContext } from 'playwright-core';
import { INTERACTION_RUN_MS, type CheckPlan } from '@artscii/shared/checks';
import type { Missing } from './evidence.ts';
import type { InputRun, InputRunHooks, OpenInputRun, PageGone } from './input-run.ts';
import { closeWithin } from './page-gone.ts';

/**
 * What an input run may take on top of its real-time part: the page's load, the screenshots, the CDP calls and the
 * decoding in between. As measured, an input run needs under 1 s of this.
 */
export const INPUT_RUN_ALLOWANCE_MS = 10_000;

/**
 * What an input run keeps back from the job's deadline: judging the evidence and closing what is still open. The
 * deadline's own close grace is 5 s; judging a job takes well under a second.
 */
export const JOB_RESERVE_MS = 10_000;

/** How long closing a run's context may take before the browser counts as stuck (as runChecks' grace). */
export const INPUT_CLOSE_GRACE_MS = 5000;

/**
 * How long a collection error waits for Chromium's crash signal before it counts as the worker's. Playwright fails
 * the page's pending calls and emits `crash` from the same step, so the two can reach the worker in either order.
 */
export const CRASH_SIGNAL_WAIT_MS = 1000;

export type InputCheck = 'interaction' | 'media-input';

/**
 * The real-time part of an input run plus the allowance. `interaction` follows its own timeline (ADR 0018), not the
 * plan's stills; `media-input` takes the first still, then up to two feeds (the image, then the video) with the rest
 * of the stills at the same distances from each feed. The default plan gives 29.35 s and 19 s.
 */
export function inputRunBudgetMs(check: InputCheck, plan: Pick<CheckPlan, 'stillTimesMs'>): number {
  const first = plan.stillTimesMs[0] ?? 0;
  const last = plan.stillTimesMs[plan.stillTimesMs.length - 1] ?? 0;
  const realTime = check === 'interaction' ? INTERACTION_RUN_MS : first + 2 * (last - first);
  return realTime + INPUT_RUN_ALLOWANCE_MS;
}

const WHAT: Record<InputCheck, string> = {
  interaction: 'pointer input',
  'media-input': 'the sample file',
};

/**
 * The `missing` text when the budget ran out: the check warns with it. When the job's deadline, not the run's own
 * budget, set the limit (a slow host, or a run before this one that took long), the piece may be fine, so the text
 * says the job ran short instead of blaming the piece.
 */
export function stalledReason(
  check: InputCheck,
  budgetMs: number,
  loaded: boolean,
  jobLimited = false,
): string {
  const s = Math.round(budgetMs / 100) / 10;
  if (jobLimited) {
    return `the check job had only ${s} s left for the run with ${WHAT[check]}, and ${
      loaded ? 'the run did not finish' : 'the piece did not load again'
    } in that time, so it was closed`;
  }
  return loaded
    ? `the piece stalled under input: the run with ${WHAT[check]} did not finish within ${s} s, so it was closed`
    : `the piece did not load again for the run with ${WHAT[check]} within ${s} s, so it was closed`;
}

const UNDER: Record<InputCheck, string> = {
  interaction: 'under pointer input',
  'media-input': 'after the file was chosen',
};

/**
 * The `missing` text when Chromium reported the run's page gone. Before any input it is still the piece's crash,
 * but not one input caused, so the text says so.
 */
export function goneReason(check: InputCheck, how: PageGone, inputSent: boolean): string {
  const what = how === 'crashed' ? 'the page crashed' : "the page's tab closed";
  return inputSent
    ? `${what} ${UNDER[check]}, so the run was ended`
    : `${what} in the run with ${WHAT[check]} before any input was sent, so the run was ended`;
}

/** The `missing` text for an input run not started because closing an earlier one hung. */
export function skippedAfterStuckReason(check: InputCheck): string {
  return `the run with ${WHAT[check]} was skipped: closing the run before it hung, so the browser is being replaced`;
}

export interface BudgetedInput<T extends object> {
  evidence: T | Missing;
  /** The budget ran out and the run was closed. */
  stalled: boolean;
  /** Chromium reported the run's page gone; the evidence is missing with goneReason. */
  gone: PageGone | null;
  /** Even closing the run's context hung: the browser should be thrown away once the job is done. */
  browserStuck: boolean;
}

export interface InputBudgetOptions<T extends object> {
  check: InputCheck;
  budgetMs: number;
  /** The job's deadline cut `budgetMs` below the run's own budget (only changes the reason). */
  jobLimited?: boolean;
  /**
   * Opens the run. `hooks.onContext` gets its context as soon as it exists, so the budget can close it mid-load;
   * `hooks.onGone` takes Chromium's crash signal for the run's page; the run's `inputSent()` calls `hooks.onInput`.
   */
  open: (hooks: InputRunHooks) => Promise<InputRun>;
  /** The input check's own collection (interaction/session.ts, media-input/session.ts). */
  collect: (open: OpenInputRun) => Promise<T | Missing>;
  graceMs?: number;
  crashWaitMs?: number;
}

/**
 * Runs one input check's collection under its budget. When the budget runs out, the run is closed (its blocked
 * requests still count for `no-network`), its evidence becomes missing with the stalled reason, and whatever the
 * collection was waiting on fails with the closed page. When Chromium reports the run's page gone first, the run
 * ends the same way with goneReason, whether the collection threw, returned or still waits on the page. An error the
 * collection throws without that signal is the caller's, as before; so is a browser that went away.
 */
export async function withInputBudget<T extends object>(
  options: InputBudgetOptions<T>,
): Promise<BudgetedInput<T>> {
  const { check, budgetMs } = options;
  if (budgetMs <= 0) {
    return {
      evidence: { missing: `the check job had no time left for the run with ${WHAT[check]}` },
      stalled: true,
      gone: null,
      browserStuck: false,
    };
  }
  // Set once the run is over, by its budget or by the crash signal: a context or run that turns up later is closed.
  let over = false;
  let loaded = false;
  let inputSent = false;
  // Set from Chromium's events; `as` keeps TypeScript from narrowing it to null for good.
  let gone = null as PageGone | null;
  let onGone: (how: PageGone) => void = () => undefined;
  const goneSignal = new Promise<{ gone: PageGone }>((resolve) => {
    onGone = (how) => {
      // The first signal wins: a crashed page that is closed afterwards stays a crash.
      if (gone || over) return;
      gone = how;
      resolve({ gone: how });
    };
  });
  const contexts: BrowserContext[] = [];
  const runs: InputRun[] = [];
  const hooks: InputRunHooks = {
    onContext: (context) => {
      contexts.push(context);
      if (over) void context.close().catch(() => undefined);
    },
    onGone: (how) => onGone(how),
    onInput: () => {
      inputSent = true;
    },
  };
  const open: OpenInputRun = async () => {
    const run = await options.open(hooks);
    runs.push(run);
    loaded = true;
    if (over) {
      await run.close();
      throw new Error('the input run was closed when its budget ran out or its page went away');
    }
    return run;
  };

  // The runs first, so their blocked requests are merged before the context goes; then any context still loading.
  // Only the close is waited for: the collection may sit in a timer until its next still before it meets the closed
  // page and settles on its own (`work` cannot reject unhandled).
  const closeAll = (): Promise<boolean> =>
    closeWithin(
      () =>
        Promise.all([
          ...runs.map((r) => r.close().catch(() => undefined)),
          ...contexts.map((c) => c.close().catch(() => undefined)),
        ]),
      options.graceMs ?? INPUT_CLOSE_GRACE_MS,
    );

  const ended = async (how: PageGone): Promise<BudgetedInput<T>> => {
    over = true;
    const browserStuck = await closeAll();
    // A browser that went away closes every page, which looks like a page closing itself: that is the worker's
    // problem, and the job fails as before (worker.ts releases it for another attempt).
    const browser = contexts[0]?.browser();
    if (browser && !browser.isConnected()) {
      throw new Error(`Chromium stopped during the run with ${WHAT[check]}`);
    }
    return {
      evidence: { missing: goneReason(check, how, inputSent) },
      stalled: false,
      gone: how,
      browserStuck,
    };
  };

  const work = options.collect(open).then(
    (evidence) => ({ evidence }),
    (error: unknown) => ({ error }),
  );
  let timer: NodeJS.Timeout | undefined;
  const budget = new Promise<'expired'>((resolve) => {
    timer = setTimeout(() => resolve('expired'), budgetMs);
  });
  const first = await Promise.race([work, budget, goneSignal]);
  if (first !== 'expired') {
    if ('gone' in first) {
      clearTimeout(timer);
      return ended(first.gone);
    }
    if ('error' in first) {
      // Wait a moment for the crash signal, still within the budget; without one, the error is the worker's.
      let waitTimer: NodeJS.Timeout | undefined;
      const wait = new Promise<'none'>((resolve) => {
        waitTimer = setTimeout(() => resolve('none'), options.crashWaitMs ?? CRASH_SIGNAL_WAIT_MS);
      });
      const signal = await Promise.race([goneSignal, wait, budget]);
      clearTimeout(waitTimer);
      clearTimeout(timer);
      if (signal !== 'none' && signal !== 'expired') return ended(signal.gone);
      throw first.error;
    }
    clearTimeout(timer);
    // The page may have crashed under the collection's last calls, which it turned into evidence of its own.
    if (gone) return ended(gone);
    return { evidence: first.evidence, stalled: false, gone: null, browserStuck: false };
  }

  clearTimeout(timer);
  over = true;
  const browserStuck = await closeAll();
  return {
    evidence: { missing: stalledReason(check, budgetMs, loaded, options.jobLimited) },
    stalled: true,
    gone: null,
    browserStuck,
  };
}
