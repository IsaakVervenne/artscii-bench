// Runtime checks, one folder per check id: src/checks/<check-id>/. `collect.ts` opens the
// output behind the harness's guard and gathers one Evidence object; each check is a pure rule over it. The input
// checks (`interaction`, `media-input`) get their own runs from collect.ts, which drive the page through
// src/input/. No check opens its own browser or touches the network guard.
import type { Browser, BrowserContext } from 'playwright-core';
import {
  checkDefinition,
  checkResultUploadSchema,
  type CheckId,
  type CheckPlan,
  type CheckResultUpload,
} from '@artscii/shared/checks';
import { CaptureTimeout } from '../capture.ts';
import { animates } from './animates/index.ts';
import { collectEvidence } from './collect.ts';
import { colour } from './colour/index.ts';
import { clip, outcome, type Evidence, type RuntimeCheck } from './evidence.ts';
import { fps } from './fps/index.ts';
import { glyphMedium } from './glyph-medium/index.ts';
import { interaction } from './interaction/index.ts';
import { mediaInput } from './media-input/index.ts';
import { memory } from './memory/index.ts';
import { noErrors } from './no-errors/index.ts';
import { noNetwork } from './no-network/index.ts';
import { renders } from './renders/index.ts';
import { responsive } from './responsive/index.ts';

/** Every runtime check this worker runs, in the order of CHECKS in @artscii/shared/checks. */
export const RUNTIME_CHECKS: ReadonlyArray<readonly [CheckId, RuntimeCheck]> = [
  ['no-network', noNetwork],
  ['no-errors', noErrors],
  ['renders', renders],
  ['animates', animates],
  ['fps', fps],
  ['glyph-medium', glyphMedium],
  ['colour', colour],
  ['responsive', responsive],
  ['interaction', interaction],
  ['media-input', mediaInput],
  ['memory', memory],
];

/** How long closing a timed-out page may take before the caller should restart the browser (as capture.ts). */
const CLOSE_GRACE_MS = 5000;

/**
 * Applies every planned rule to the evidence. A rule that throws is a bug in the checker, not in the piece: it
 * becomes a warn with the error, so one broken rule does not cost the other results. So does a result the server
 * would refuse (a value that is not finite, details over the cap, a fail from a warn-only check): the server
 * refuses the whole upload, and the job would lose all its results to one of them.
 */
export function judge(evidence: Evidence, skip: readonly CheckId[]): CheckResultUpload[] {
  const skipped = new Set(skip);
  return RUNTIME_CHECKS.filter(([id]) => !skipped.has(id)).map(([id, rule]) => {
    let result: CheckResultUpload;
    try {
      result = rule(evidence);
    } catch (error) {
      return outcome(id, 'warn', null, {
        error: clip(error instanceof Error ? error.message : String(error)),
      });
    }
    const parsed = checkResultUploadSchema.safeParse(result);
    const issue = parsed.success
      ? result.status === 'fail' && !checkDefinition(id)?.hard
        ? 'a warn-only check cannot fail'
        : null
      : (parsed.error.issues[0]?.message ?? 'invalid');
    if (issue === null) return result;
    return outcome(id, 'warn', null, {
      error: clip(`the result was not valid (${issue}), so it is stored as a warn`),
      status: result.status,
    });
  });
}

export interface RunChecksResult {
  results: CheckResultUpload[];
  blockedCount: number;
  /** A stalled input run's context would not close: drop the browser once the results are uploaded. */
  browserStuck: boolean;
}

/**
 * One check job, start to end, under the plan's deadline. On timeout every context the job opened is closed and
 * the job fails with a CaptureTimeout, whose `browserStuck` says whether even that hung. The input runs have
 * budgets of their own inside it (input-budget.ts) that end JOB_RESERVE_MS before the deadline, so a piece that
 * stalls only under input costs its input check, not the job.
 */
export async function runChecks(
  browser: Browser,
  renderUrl: string,
  plan: CheckPlan,
): Promise<RunChecksResult> {
  const contexts: BrowserContext[] = [];
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  let browserStuck = false;
  const deadlineAt = performance.now() + plan.timeoutMs;

  const work = (async (): Promise<RunChecksResult> => {
    const evidence = await collectEvidence(browser, renderUrl, plan, {
      deadlineAt,
      onBrowserStuck: () => {
        browserStuck = true;
      },
      onContext: (c) => {
        contexts.push(c);
        // The timeline may still open the portrait context after the deadline closed the others.
        if (timedOut) void c.close().catch(() => undefined);
      },
    });
    return {
      results: judge(evidence, plan.skip),
      blockedCount: evidence.network.blockedCount,
      browserStuck,
    };
  })();

  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const closing = Promise.all(contexts.map((c) => c.close().catch(() => undefined)));
      const grace = new Promise<'stuck'>((resolve) =>
        setTimeout(() => resolve('stuck'), CLOSE_GRACE_MS),
      );
      void Promise.race([closing.then(() => 'closed' as const), grace]).then((how) =>
        reject(new CaptureTimeout(plan.timeoutMs, how === 'stuck')),
      );
    }, plan.timeoutMs);
  });

  // Closing the contexts on timeout makes the work fail with "target closed" before the deadline settles; the
  // caller should hear about the timeout instead. The work can also finish after that close: an input run whose page
  // the deadline closed reads as a tab that closed under input, so once the deadline fired its result does not
  // count either.
  const guarded = work.then(
    (result) => (timedOut ? deadline : result),
    (error: unknown) => (timedOut ? deadline : Promise.reject(error)),
  );

  try {
    return await Promise.race([guarded, deadline]);
  } finally {
    clearTimeout(timer);
    guarded.catch(() => undefined);
    deadline.catch(() => undefined);
  }
}
