import type { Browser, BrowserContext } from 'playwright-core';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CHECK_PLAN } from '@artscii/shared/checks';
import {
  CRASH_SIGNAL_WAIT_MS,
  goneReason,
  INPUT_RUN_ALLOWANCE_MS,
  inputRunBudgetMs,
  JOB_RESERVE_MS,
  withInputBudget,
} from './input-budget.ts';
import type { InputRun, InputRunHooks } from './input-run.ts';

const never = <T>() => new Promise<T>(() => undefined);

function fakeRun(close: () => Promise<void>, hooks?: InputRunHooks): InputRun {
  return {
    page: {} as InputRun['page'],
    context: {} as BrowserContext,
    loadedAt: performance.now(),
    exceptions: () => 0,
    inputSent: () => hooks?.onInput(),
    close,
  };
}

/** A context whose browser is still connected (or not), for the crash path's check. */
function fakeContext(connected = true, onClose: () => void = () => undefined): BrowserContext {
  return {
    browser: () => ({ isConnected: () => connected }) as Browser,
    close: async () => onClose(),
  } as unknown as BrowserContext;
}

describe('input run budgets', () => {
  it('gives the default plan 29.35 s and 19 s, and the job its reserve', () => {
    expect(inputRunBudgetMs('interaction', DEFAULT_CHECK_PLAN)).toBe(29_350);
    expect(inputRunBudgetMs('media-input', DEFAULT_CHECK_PLAN)).toBe(19_000);
    expect(INPUT_RUN_ALLOWANCE_MS).toBe(10_000);
    // Main run (memory window 31 s) and portrait, then both input runs at their full budgets, then the reserve. The
    // 120 s deadline leaves at least 20 s on top of that for page loads and slow screenshots on a slower host, so a
    // piece that stalls under pointer input does not cost `media-input` its run.
    const worst =
      DEFAULT_CHECK_PLAN.memoryEndMs +
      DEFAULT_CHECK_PLAN.portraitAtMs +
      inputRunBudgetMs('interaction', DEFAULT_CHECK_PLAN) +
      inputRunBudgetMs('media-input', DEFAULT_CHECK_PLAN) +
      JOB_RESERVE_MS;
    expect(worst).toBe(91_350);
    expect(DEFAULT_CHECK_PLAN.timeoutMs - worst).toBeGreaterThanOrEqual(20_000);
    // A healthy job with both input runs: their real-time parts only, at least 50 s before the deadline.
    const healthy =
      DEFAULT_CHECK_PLAN.memoryEndMs +
      DEFAULT_CHECK_PLAN.portraitAtMs +
      inputRunBudgetMs('interaction', DEFAULT_CHECK_PLAN) +
      inputRunBudgetMs('media-input', DEFAULT_CHECK_PLAN) -
      2 * INPUT_RUN_ALLOWANCE_MS;
    expect(DEFAULT_CHECK_PLAN.timeoutMs - healthy).toBeGreaterThanOrEqual(50_000);
  });

  it('passes a run that finishes in time through unchanged', async () => {
    const out = await withInputBudget({
      check: 'interaction',
      budgetMs: 1000,
      open: async () => fakeRun(async () => undefined),
      collect: async (open) => {
        await open();
        return { ok: true };
      },
    });
    expect(out).toEqual({
      evidence: { ok: true },
      stalled: false,
      gone: null,
      browserStuck: false,
    });
  });

  it('passes a collection error before the budget on to the caller', async () => {
    await expect(
      withInputBudget({
        check: 'interaction',
        budgetMs: 1000,
        crashWaitMs: 10,
        open: async () => fakeRun(async () => undefined),
        collect: async () => {
          throw new Error('worker bug');
        },
      }),
    ).rejects.toThrow('worker bug');
  });

  it('closes the run when the budget runs out and warns with the reason', async () => {
    let closed = 0;
    const out = await withInputBudget({
      check: 'media-input',
      budgetMs: 50,
      open: async () =>
        fakeRun(async () => {
          closed += 1;
        }),
      collect: async (open) => {
        await open();
        return never<{ ok: true }>();
      },
    });
    expect(closed).toBe(1);
    expect(out).toEqual({
      evidence: {
        missing:
          'the piece stalled under input: the run with the sample file did not finish within 0.1 s, so it was closed',
      },
      stalled: true,
      gone: null,
      browserStuck: false,
    });
  });

  it('says the job ran short, not that the piece stalled, when the job deadline set the limit', async () => {
    const out = await withInputBudget({
      check: 'interaction',
      budgetMs: 40,
      jobLimited: true,
      open: async () => fakeRun(async () => undefined),
      collect: async (open) => {
        await open();
        return never<{ ok: true }>();
      },
    });
    expect(out.evidence).toEqual({
      missing:
        'the check job had only 0 s left for the run with pointer input, and the run did not finish in that time, so it was closed',
    });
  });

  it('closes a context that is still loading, and one that appears after the budget', async () => {
    const closes: string[] = [];
    const context = (name: string) =>
      ({
        close: async () => {
          closes.push(name);
        },
      }) as unknown as BrowserContext;
    let late: ((c: BrowserContext) => void) | null = null;
    const out = await withInputBudget({
      check: 'interaction',
      budgetMs: 30,
      open: (hooks) => {
        hooks.onContext(context('loading'));
        late = hooks.onContext;
        return never<InputRun>();
      },
      collect: async (open) => open(),
    });
    expect(out.evidence).toEqual({
      missing:
        'the piece did not load again for the run with pointer input within 0 s, so it was closed',
    });
    late!(context('late'));
    expect(closes).toEqual(['loading', 'late']);
  });

  it('reports a stuck browser when closing hangs past the grace', async () => {
    const out = await withInputBudget({
      check: 'interaction',
      budgetMs: 20,
      graceMs: 30,
      open: async () => fakeRun(never),
      collect: async (open) => {
        await open();
        return never<{ ok: true }>();
      },
    });
    expect(out).toMatchObject({ stalled: true, browserStuck: true });
  });

  it('warns without opening a run when the job has no time left', async () => {
    let opened = false;
    const out = await withInputBudget({
      check: 'interaction',
      budgetMs: -5,
      open: async () => {
        opened = true;
        return fakeRun(async () => undefined);
      },
      collect: async (open) => open().then(() => ({ ok: true })),
    });
    expect(opened).toBe(false);
    expect(out.evidence).toEqual({
      missing: 'the check job had no time left for the run with pointer input',
    });
  });
});

describe('input runs whose page went away', () => {
  it('names the crash, under input or before it', () => {
    expect(goneReason('interaction', 'crashed', true)).toBe(
      'the page crashed under pointer input, so the run was ended',
    );
    expect(goneReason('media-input', 'crashed', true)).toBe(
      'the page crashed after the file was chosen, so the run was ended',
    );
    expect(goneReason('interaction', 'closed', true)).toBe(
      "the page's tab closed under pointer input, so the run was ended",
    );
    expect(goneReason('media-input', 'crashed', false)).toBe(
      'the page crashed in the run with the sample file before any input was sent, so the run was ended',
    );
  });

  it('ends the run on the crash signal while the collection still waits on the page', async () => {
    let closed = 0;
    const started = performance.now();
    const out = await withInputBudget({
      check: 'interaction',
      budgetMs: 10_000,
      open: async (hooks) => {
        hooks.onContext(fakeContext());
        const run = fakeRun(async () => {
          closed += 1;
        }, hooks);
        // Input goes out, then Chromium reports the renderer gone; the screenshot the collection waits on never
        // returns.
        setTimeout(() => hooks.onGone('crashed'), 20);
        return run;
      },
      collect: async (open) => {
        const run = await open();
        run.inputSent();
        return never<{ ok: true }>();
      },
    });
    expect(out).toEqual({
      evidence: { missing: 'the page crashed under pointer input, so the run was ended' },
      stalled: false,
      gone: 'crashed',
      browserStuck: false,
    });
    expect(closed).toBe(1);
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it('takes a crash signal that arrives just after the error it caused', async () => {
    let hooksOf = null as InputRunHooks | null;
    const out = await withInputBudget({
      check: 'media-input',
      budgetMs: 10_000,
      open: async (hooks) => {
        hooksOf = hooks;
        hooks.onContext(fakeContext());
        return fakeRun(async () => undefined, hooks);
      },
      collect: async (open) => {
        const run = await open();
        run.inputSent();
        setTimeout(() => hooksOf!.onGone('crashed'), 30);
        throw new Error('Target page, context or browser has been closed');
      },
    });
    expect(out).toMatchObject({
      evidence: { missing: 'the page crashed after the file was chosen, so the run was ended' },
      gone: 'crashed',
    });
  });

  it('prefers the crash over evidence the collection made of the failed calls', async () => {
    let hooksOf = null as InputRunHooks | null;
    const out = await withInputBudget({
      check: 'media-input',
      budgetMs: 10_000,
      open: async (hooks) => {
        hooksOf = hooks;
        hooks.onContext(fakeContext());
        return fakeRun(async () => undefined, hooks);
      },
      collect: async (open) => {
        await open();
        // A tab that closed before any input: no inputSent().
        hooksOf!.onGone('closed');
        return { missing: 'the file inputs could not be read: Target closed' };
      },
    });
    expect(out.evidence).toEqual({
      missing:
        "the page's tab closed in the run with the sample file before any input was sent, so the run was ended",
    });
  });

  it('still fails with a worker error that comes without a crash signal', async () => {
    const started = performance.now();
    await expect(
      withInputBudget({
        check: 'interaction',
        budgetMs: 10_000,
        open: async (hooks) => {
          hooks.onContext(fakeContext());
          return fakeRun(async () => undefined, hooks);
        },
        collect: async (open) => {
          (await open()).inputSent();
          throw new TypeError('worker bug');
        },
      }),
    ).rejects.toThrow('worker bug');
    // It waited for a signal that never came, and no longer.
    const waited = performance.now() - started;
    expect(waited).toBeGreaterThanOrEqual(CRASH_SIGNAL_WAIT_MS - 50);
    expect(waited).toBeLessThan(CRASH_SIGNAL_WAIT_MS + 2000);
  });

  it('fails the job when the whole browser went away, not just the page', async () => {
    await expect(
      withInputBudget({
        check: 'interaction',
        budgetMs: 10_000,
        open: async (hooks) => {
          hooks.onContext(fakeContext(false));
          setTimeout(() => hooks.onGone('closed'), 10);
          return fakeRun(async () => undefined, hooks);
        },
        collect: async (open) => {
          await open();
          return never<{ ok: true }>();
        },
      }),
    ).rejects.toThrow(/Chromium stopped during the run with pointer input/);
  });

  it('ignores a crash signal after the budget ran out', async () => {
    let hooksOf = null as InputRunHooks | null;
    const out = await withInputBudget({
      check: 'interaction',
      budgetMs: 30,
      open: async (hooks) => {
        hooksOf = hooks;
        hooks.onContext(fakeContext(true, () => hooks.onGone('closed')));
        return fakeRun(async () => undefined, hooks);
      },
      collect: async (open) => {
        await open();
        return never<{ ok: true }>();
      },
    });
    hooksOf!.onGone('crashed');
    expect(out).toMatchObject({ stalled: true, gone: null });
  });
});
