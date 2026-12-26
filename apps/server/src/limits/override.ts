// "Start anyway": the user lets one queued run past the limit gate once, while its account is in NO-NEW or STALE.
// The thresholds stay as they are for every other run; the override is a row on the run's queued job
// (job_limit_override), which the queue's next claim of that job consumes (jobs/queue.ts) and the gate honours for
// NO-NEW and STALE only (gate.ts). SAVE, the UNKNOWN daily cap and max_parallel still hold.
import { ulid } from 'ulid';
import { TURN_JOB_KINDS } from '@artscii/shared/launcher';
import {
  isOverridable,
  type OverridableState,
  type RunWait,
  type StartAnywaySet,
  type StartedOverLimit,
} from '@artscii/shared/limits';
import type { Db } from '../db/database.ts';
import type { LimitGate } from './gate.ts';

export type StartAnywayResult =
  { ok: true; set: StartAnywaySet } | { ok: false; statusCode: 404 | 409; error: string };

/** What the route answers when the gate holds the run for a reason "Start anyway" does not lift. */
export function notOverridable(wait: RunWait | undefined): string {
  if (!wait) return 'The limit gate does not hold this run; it starts as soon as a runner is free.';
  switch (wait.kind) {
    case 'parallel':
      return (
        `This run waits for a free slot on ${wait.accountLabel} (max parallel), which Start anyway does not ` +
        `lift. It starts once a running turn on ${wait.accountLabel} finishes.`
      );
    case 'daily-cap':
      return (
        'This run waits on the daily turn cap for accounts without limit data, which Start anyway does not lift. ' +
        'Raise limits.unknownDailyCap in Settings.'
      );
    case 'limit':
      return (
        `${wait.accountLabel} is in ${wait.state}, which Start anyway does not pass. Wait for the window to ` +
        'reset; running turns finish meanwhile.'
      );
  }
}

/**
 * Records "Start anyway" on the run's queued turn job, when the gate holds it in NO-NEW or STALE right now. In one
 * IMMEDIATE transaction, so the check and the insert see the same queue as a claim would.
 */
export function startAnyway(
  db: Db,
  gate: LimitGate | undefined,
  runId: string,
  setBy: string,
  now: Date,
): StartAnywayResult {
  return db
    .transaction((): StartAnywayResult => {
      const run = db
        .prepare<[string], { status: string }>('SELECT status FROM run WHERE id = ?')
        .get(runId);
      if (!run) {
        return {
          ok: false,
          statusCode: 404,
          error: 'There is no run with this id. Reload the board.',
        };
      }
      const job =
        run.status === 'queued'
          ? db
              .prepare<{ runId: string; kinds: string }, { id: string; open: number }>(
                `SELECT j.id,
                        EXISTS (SELECT 1 FROM job_limit_override o
                                WHERE o.job_id = j.id AND o.used_at IS NULL) AS open
                 FROM job j
                 WHERE j.status = 'queued' AND j.kind IN (SELECT value FROM json_each(@kinds))
                   AND json_extract(j.payload_json, '$.runId') = @runId
                 ORDER BY j.created_at, j.id LIMIT 1`,
              )
              .get({ runId, kinds: JSON.stringify(TURN_JOB_KINDS) })
          : undefined;
      if (!job) {
        return {
          ok: false,
          statusCode: 409,
          error: 'This run is not queued any more, so there is nothing to start. Reload the board.',
        };
      }
      if (job.open === 1) {
        return {
          ok: false,
          statusCode: 409,
          error: 'Start anyway is already set for this run; it starts at the next claim.',
        };
      }
      const wait = gate?.waits().get(runId);
      if (!wait || wait.kind !== 'limit' || !isOverridable(wait.state)) {
        return { ok: false, statusCode: 409, error: notOverridable(wait) };
      }
      const setAt = now.toISOString();
      db.prepare(
        `INSERT INTO job_limit_override (id, job_id, run_id, set_at, set_by, state, account_label, reason)
         VALUES (@id, @jobId, @runId, @setAt, @setBy, @state, @accountLabel, @reason)`,
      ).run({
        id: ulid(now.getTime()),
        jobId: job.id,
        runId,
        setAt,
        setBy,
        state: wait.state,
        accountLabel: wait.accountLabel,
        reason: wait.reason,
      });
      return { ok: true, set: { setAt, state: wait.state } };
    })
    .immediate();
}

interface OverrideRow {
  run_id: string;
  set_at: string;
  state: OverridableState;
  account_label: string;
  reason: string;
  used_at: string | null;
  passed_state: OverridableState | null;
}

export interface OverrideMarks {
  /** Runs with an open "Start anyway", waiting for their next claim. */
  pending: Map<string, StartAnywaySet>;
  /** Runs a claim started over the limit; the latest such claim per run. */
  started: Map<string, StartedOverLimit>;
}

/** The "Start anyway" marks of these runs, for the board and the run history. */
export function overrideMarks(db: Db, runIds: readonly string[]): OverrideMarks {
  const marks: OverrideMarks = { pending: new Map(), started: new Map() };
  if (runIds.length === 0) return marks;
  const rows = db
    .prepare<[string], OverrideRow>(
      `SELECT run_id, set_at, state, account_label, reason, used_at, passed_state
       FROM job_limit_override
       WHERE run_id IN (SELECT value FROM json_each(?))
       ORDER BY set_at, id`,
    )
    .all(JSON.stringify(runIds));
  // Oldest first, so the last row written per run wins.
  for (const r of rows) {
    if (r.used_at === null) marks.pending.set(r.run_id, { setAt: r.set_at, state: r.state });
    else if (r.passed_state !== null) {
      marks.started.set(r.run_id, {
        at: r.used_at,
        state: r.passed_state,
        accountLabel: r.account_label,
        reason: r.reason,
      });
    }
  }
  return marks;
}
