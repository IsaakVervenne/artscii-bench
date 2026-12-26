import { FAKE_HOST_PREFIX } from '@artscii/shared/runs';

const ALIAS = /^[A-Za-z_][A-Za-z0-9_]*$/;

function checkAlias(alias: string): string {
  if (!ALIAS.test(alias)) throw new Error(`not an SQL alias: ${alias}`);
  return alias;
}

/**
 * The one rule for which runs count: a run flagged as entered by mistake stays in the database and
 * on disk, but no statistic, leaderboard, chart, failure rate or scoring queue may see it. Every such query adds
 * this condition for each `run` it joins, instead of writing `flagged_at IS NULL` itself, so a later change to
 * the rule (for example T3 runs getting the flag too) lands everywhere at once.
 *
 * The fake launcher's runs ride on the same rule: the fake runner flags each run it claims (* FAKE_RUN_FLAG_REASON), so a canned tulip never counts as a model's answer.
 *
 * The alias is interpolated into SQL, so it must be a fixed identifier from the calling code, never input.
 */
export function countedRun(alias = 'r'): string {
  return `${checkAlias(alias)}.flagged_at IS NULL`;
}

/**
 * The rule for which scores count: a human score (no judge run) always, an AI score only while its judge
 * run counts. A fake judge run (the fake launcher) is flagged like every fake run, but its score is an
 * ordinary `score` row of a counted output; without this condition a canned fake verdict, or one from a judge run
 * flagged as entered by mistake, would average in with real ones. Every query that reads `score` adds it for its
 * alias (counted-guard.test.ts fails on one that does not), so the first AI-score reader cannot forget it.
 */
export function countedScore(alias = 's'): string {
  const a = checkAlias(alias);
  return (
    `(${a}.judge_run_id IS NULL OR EXISTS ` +
    `(SELECT 1 FROM run score_run WHERE score_run.id = ${a}.judge_run_id AND ${countedRun('score_run')}))`
  );
}

/** The flag reason the fake runner gives every run it claims. */
export const FAKE_RUN_FLAG_REASON =
  "a fake launcher run (ARTSCII_FAKE_LAUNCHER) with a canned answer, not a model's";

/**
 * A flagged run on a `fake-*` host: one the fake runner made and flagged. Never part of a count. Only
 * the two views that exist to try the path from launch to output without spending limits add it back next to
 * countedRun(): the run board, so the fake run and its Output link show, and the capture sweep, so its output
 * gets stills like any other. Keyed on the host, not on the reason text, which a person could type too.
 */
export function fakeRun(alias = 'r'): string {
  const a = checkAlias(alias);
  return (
    `(${a}.flagged_at IS NOT NULL AND ${a}.target_id IN ` +
    `(SELECT id FROM target WHERE host_id GLOB '${FAKE_HOST_PREFIX}*'))`
  );
}
