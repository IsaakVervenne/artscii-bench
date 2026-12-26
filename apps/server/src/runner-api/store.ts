// What a T3 runner's work turns into in the database. It is apart from launcher/t3cli.ts, so the
// runner service serves the in-process and the standalone runner alike): the turn, output and run rows of a
// delivered turn, the host's health, and the accounts and targets seeded from a capabilities report.
import { createHash } from 'node:crypto';
import { ulid } from 'ulid';
import type {
  CollectedOutput,
  HostHealth,
  RunHandle,
  RunJob,
  TargetCapability,
} from '@artscii/shared/launcher';
import { versionLabel, type Mode } from '@artscii/shared/prompts';
import type { Family, Purpose, RunStatus } from '@artscii/shared/runs';
import { placeholderLabel } from '../accounts/store.ts';
import type { Db } from '../db/database.ts';
import { flagFromDb } from '../runs/prompt-version.ts';
import { tooLargeMessage } from '../outputs/config.ts';
import {
  outputRelativePath,
  removeOutputDir,
  writeOutputFiles,
  type OutputMeta,
} from '../outputs/storage.ts';

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

interface RunInfo {
  id: string;
  batch_id: string;
  purpose: Purpose;
  mode: Mode;
  web_allowed: number;
  subagents_allowed: number;
  solid_backing_allowed: number | null;
  composed_sha256: string;
  slug: string;
  version: number;
  prompt_sha256: string;
  target_id: string;
  host_id: string;
  account_id: string | null;
  provider_instance_id: string | null;
  harness: string | null;
  model: string;
  family: Family;
}

// Every statement here reads or changes one run by id and counts nothing (AGENTS.md: countedRun applies to
// queries that count, rank or queue runs; counted-guard.test.ts lists this function).
function prepareQueries(db: Db) {
  return {
    runInfo: db.prepare<[string], RunInfo>(
      `SELECT r.id, r.batch_id, r.purpose, r.mode, r.web_allowed, r.subagents_allowed,
              r.solid_backing_allowed, r.composed_sha256,
              p.slug, pv.version, pv.sha256 AS prompt_sha256, t.id AS target_id, t.host_id, t.account_id,
              t.provider_instance_id, t.harness, t.model, t.family
       FROM run r
       JOIN prompt_version pv ON pv.id = r.prompt_version_id
       JOIN prompt p ON p.id = pv.prompt_id
       JOIN target t ON t.id = r.target_id
       WHERE r.id = ?`,
    ),
    turnAt: db.prepare<[string, number], { id: string; t3_run_id: string | null }>(
      'SELECT id, t3_run_id FROM turn WHERE run_id = ? AND ordinal = ?',
    ),
    outputOfTurn: db.prepare<[string], { id: string }>('SELECT id FROM output WHERE turn_id = ?'),
    insertTurn: db.prepare(
      `INSERT INTO turn (id, run_id, ordinal, kind, message_sha256, t3_run_id, requested_at, completed_at,
                         wall_ms, reported_model, status, error)
       VALUES (@id, @runId, @ordinal, @kind, @messageSha256, @t3RunId, @requestedAt, @completedAt, @wallMs,
               @reportedModel, @status, @error)`,
    ),
    insertOutput: db.prepare(
      `INSERT INTO output (id, run_id, turn_id, parent_output_id, round, source, extraction, warnings_json,
                           sha256, bytes, path, created_at)
       VALUES (@id, @runId, @turnId, @parentId, @round, @source, @extraction, @warnings, @sha256, @bytes,
               @path, @createdAt)`,
    ),
    setRunStatus: db.prepare(
      `UPDATE run SET status = @status, error = @error, t3_archive = @archive, t3_archive_detail = @detail
       WHERE id = @runId`,
    ),
    setRunRunning: db.prepare(
      `UPDATE run SET status = 'running', error = NULL WHERE id = ? AND status IN ('queued', 'running')`,
    ),
    setArchive: db.prepare(
      'UPDATE run SET t3_archive = @archive, t3_archive_detail = @detail WHERE id = @runId',
    ),
    // What the late watch's delivery checks before it stores anything.
    lateRun: db.prepare<[string], { status: string; t3_thread_id: string | null }>(
      'SELECT status, t3_thread_id FROM run WHERE id = ?',
    ),
    lateTurn: db.prepare<
      [string],
      {
        id: string;
        t3_run_id: string | null;
        status: string;
        requested_at: string;
        collected_late_at: string | null;
      }
    >(
      `SELECT id, t3_run_id, status, requested_at, collected_late_at FROM turn
       WHERE run_id = ? AND ordinal = 0`,
    ),
    openJob: db.prepare<[string], { id: string }>(
      `SELECT id FROM job WHERE status IN ('queued', 'claimed') AND kind IN ('run', 'followup', 'judge')
         AND json_extract(payload_json, '$.runId') = ? LIMIT 1`,
    ),
    setLateTurn: db.prepare(
      `UPDATE turn SET status = @status, error = @error, completed_at = @at, wall_ms = @wallMs,
         reported_model = coalesce(@reportedModel, reported_model), collected_late_at = @at
       WHERE id = @turnId`,
    ),
    setLateRun: db.prepare('UPDATE run SET status = @status, error = @error WHERE id = @runId'),
  };
}

/** What the late watch's delivery did: stored, stored before, or refused with the reason. */
export type LateStored = { stored: 'delivered' | 'already' } | { refused: string };

export interface T3DeliveryOptions {
  db: Db;
  dataDir: string;
  maxOutputBytes: number;
  now?: () => Date;
}

/**
 * Stores what a turn produced: the turn row, the output row and files, and the run's status, in one
 * transaction. Idempotent per run and turn: a job whose delivery threw, or whose lease ran out
 * after it, is delivered again by the next claim, and that second delivery finds the turn and changes nothing.
 * A turn row with another T3 run id is refused, because then two different answers claim one turn.
 */
export function createT3Delivery(options: T3DeliveryOptions) {
  const { db, dataDir, maxOutputBytes } = options;
  const now = options.now ?? (() => new Date());
  const q = prepareQueries(db);

  function info(runId: string): RunInfo {
    const row = q.runInfo.get(runId);
    if (!row)
      throw new Error(
        `Run ${runId} has a job but no run row; queue the run again from the launch dialog.`,
      );
    return row;
  }

  /**
   * The output row and its files for a turn whose row exists. Inside the caller's transaction, last: a failed write
   * rolls the rows back, and the caller removes the returned folder if the transaction throws later.
   */
  function storeOutput(
    run: RunInfo,
    runId: string,
    turnId: string,
    ordinal: number,
    outcome: Extract<CollectedOutput, { ok: true }>,
    requestedAt: string,
    at: string,
  ): string {
    const outputId = ulid();
    const parentId =
      ordinal === 0
        ? null
        : (() => {
            const prev = q.turnAt.get(runId, ordinal - 1);
            return prev ? (q.outputOfTurn.get(prev.id)?.id ?? null) : null;
          })();
    const relativePath = outputRelativePath(run.slug, run.version, runId, outputId);
    const bytes = Buffer.byteLength(outcome.html, 'utf8');
    const outputSha = sha256(outcome.html);
    const source = ordinal === 0 ? 'initial' : 'followup';
    q.insertOutput.run({
      id: outputId,
      runId,
      turnId,
      parentId,
      round: ordinal,
      source,
      extraction: outcome.extraction,
      warnings: JSON.stringify(outcome.warnings),
      sha256: outputSha,
      bytes,
      path: relativePath,
      createdAt: at,
    });
    const meta: OutputMeta = {
      format: 1,
      outputId,
      runId,
      turnId,
      batchId: run.batch_id,
      prompt: {
        slug: run.slug,
        version: run.version,
        label: versionLabel(run.slug, run.version),
        sha256: run.prompt_sha256,
      },
      composedSha256: run.composed_sha256,
      mode: run.mode,
      webAllowed: run.web_allowed === 1,
      subagentsAllowed: run.subagents_allowed === 1,
      solidBackingAllowed: flagFromDb(run.solid_backing_allowed),
      purpose: run.purpose,
      target: {
        id: run.target_id,
        hostId: run.host_id,
        accountId: run.account_id,
        providerInstanceId: run.provider_instance_id,
        harness: run.harness,
        model: run.model,
        family: run.family,
      },
      turn: {
        ordinal,
        kind: ordinal === 0 ? 'initial' : 'followup',
        requestedAt,
        completedAt: at,
      },
      output: {
        round: ordinal,
        source,
        extraction: outcome.extraction,
        warnings: outcome.warnings,
        sha256: outputSha,
        bytes,
        createdAt: at,
      },
    };
    // Written with `wx` (outputs/storage.ts): an output's files are never overwritten.
    return writeOutputFiles(dataDir, relativePath, outcome.html, meta);
  }

  /** Returns `delivered` for a new turn, `already` when this turn was stored before. */
  function deliver(
    job: RunJob,
    handle: RunHandle,
    collected: CollectedOutput,
  ): 'delivered' | 'already' {
    const run = info(job.runId);
    const ordinal = handle.turn.ordinal;
    const at = now().toISOString();
    let writtenDir = null as string | null;
    let result: 'delivered' | 'already' = 'delivered';

    // Stored as `<failure>: <detail>`, so the run board says what went wrong and where.
    let failure: string | null = collected.ok ? null : `${collected.error}: ${collected.detail}`;
    if (collected.ok) {
      const bytes = Buffer.byteLength(collected.html, 'utf8');
      if (bytes > maxOutputBytes) failure = `too-large: ${tooLargeMessage(bytes, maxOutputBytes)}`;
    }
    const outcome = failure === null && collected.ok ? collected : null;
    try {
      db.transaction(() => {
        const existing = q.turnAt.get(job.runId, ordinal);
        if (existing) {
          if (
            existing.t3_run_id &&
            handle.turn.t3RunId &&
            existing.t3_run_id !== handle.turn.t3RunId
          ) {
            throw new Error(
              `Turn ${ordinal} of run ${job.runId} is stored for T3 run ${existing.t3_run_id}, not ` +
                `${handle.turn.t3RunId}; look at the thread in T3 before queueing the run again.`,
            );
          }
          result = 'already';
          return;
        }
        const turnId = ulid();
        const status = outcome ? 'done' : 'failed';
        const error = failure;
        q.insertTurn.run({
          id: turnId,
          runId: job.runId,
          ordinal,
          kind: ordinal === 0 ? 'initial' : 'followup',
          messageSha256: sha256(job.message),
          t3RunId: handle.turn.t3RunId,
          requestedAt: handle.turn.requestedAt,
          completedAt: at,
          wallMs: Math.max(0, Date.parse(at) - Date.parse(handle.turn.requestedAt)),
          reportedModel: outcome ? outcome.reportedModel : null,
          status,
          error,
        });
        q.setRunStatus.run({
          runId: job.runId,
          status,
          error,
          archive: 'pending',
          detail: 'not archived yet',
        });
        if (!outcome) return;

        writtenDir = storeOutput(
          run,
          job.runId,
          turnId,
          ordinal,
          outcome,
          handle.turn.requestedAt,
          at,
        );
      })();
    } catch (err) {
      if (writtenDir) removeOutputDir(writtenDir);
      throw err;
    }
    return result;
  }

  /**
   * The answer of a run's first turn that ended after the runner had abandoned it. It fills the abandoned turn
   * in place (the same turn row, now `done` with `collected_late_at`) and makes the run `done`, so the output counts
   * like any other and the capture and check sweeps pick it up. Refused unless the run is still abandoned on that
   * very thread and T3 run, and no job of the run is open: then nothing else has stored or is storing this turn.
   * The caller has checked that the run is the host's. Idempotent: a repeat answers `already`.
   */
  function deliverLate(handle: RunHandle, collected: CollectedOutput): LateStored {
    const runId = handle.runId;
    const run = info(runId);
    const at = now().toISOString();
    let failure: string | null = collected.ok ? null : `${collected.error}: ${collected.detail}`;
    if (collected.ok) {
      const bytes = Buffer.byteLength(collected.html, 'utf8');
      if (bytes > maxOutputBytes) failure = `too-large: ${tooLargeMessage(bytes, maxOutputBytes)}`;
    }
    const outcome = failure === null && collected.ok ? collected : null;
    let writtenDir = null as string | null;
    try {
      return db.transaction((): LateStored => {
        const turn = q.lateTurn.get(runId);
        if (turn?.collected_late_at) return { stored: 'already' };
        if (handle.turn.ordinal !== 0) {
          return { refused: "Only a run's first turn is collected late." };
        }
        const row = q.lateRun.get(runId)!;
        if (row.status !== 'abandoned' || !turn || turn.status !== 'abandoned') {
          return {
            refused: `Run ${runId} is ${row.status} now, not abandoned; nothing was stored.`,
          };
        }
        if (!handle.threadId || row.t3_thread_id !== handle.threadId) {
          return {
            refused: `Run ${runId} is stored for another thread than ${handle.threadId ?? 'none'}.`,
          };
        }
        if (turn.t3_run_id && handle.turn.t3RunId && turn.t3_run_id !== handle.turn.t3RunId) {
          return {
            refused: `Turn 0 of run ${runId} is stored for T3 run ${turn.t3_run_id}, not ${handle.turn.t3RunId}.`,
          };
        }
        if (q.openJob.get(runId)) {
          return { refused: `A job of run ${runId} is open; it stores the run's turn itself.` };
        }
        const status = outcome ? 'done' : 'failed';
        q.setLateTurn.run({
          turnId: turn.id,
          status,
          error: failure,
          at,
          // Until the turn metrics arrive: the runner's wall time and T3's own times replace these.
          wallMs: Math.max(0, Date.parse(at) - Date.parse(turn.requested_at)),
          reportedModel: outcome ? outcome.reportedModel : null,
        });
        q.setLateRun.run({ runId, status, error: failure });
        if (outcome) {
          writtenDir = storeOutput(run, runId, turn.id, 0, outcome, handle.turn.requestedAt, at);
        }
        return { stored: 'delivered' };
      })();
    } catch (err) {
      if (writtenDir) removeOutputDir(writtenDir);
      throw err;
    }
  }

  /** Stores a turn that ended without an answer, unless that turn is stored already. */
  function recordFailure(
    job: RunJob,
    handle: RunHandle | null,
    status: Extract<RunStatus, 'failed' | 'abandoned' | 'needs-approval'>,
    error: string,
  ): void {
    info(job.runId);
    const at = now().toISOString();
    const ordinal = handle?.turn.ordinal ?? 0;
    db.transaction(() => {
      if (!q.turnAt.get(job.runId, ordinal)) {
        const requestedAt = handle?.turn.requestedAt ?? at;
        q.insertTurn.run({
          id: ulid(),
          runId: job.runId,
          ordinal,
          kind: ordinal === 0 ? 'initial' : 'followup',
          messageSha256: sha256(job.message),
          t3RunId: handle?.turn.t3RunId ?? null,
          requestedAt,
          completedAt: at,
          wallMs: Math.max(0, Date.parse(at) - Date.parse(requestedAt)),
          reportedModel: null,
          status,
          error,
        });
      }
      q.setRunStatus.run({
        runId: job.runId,
        status,
        error,
        archive: handle?.threadId ? 'pending' : null,
        detail: handle?.threadId ? 'not archived yet' : null,
      });
    })();
  }

  return {
    deliver,
    deliverLate,
    recordFailure,
    markRunning: (runId: string) => q.setRunRunning.run(runId),
    setArchive: (runId: string, archive: string, detail: string | null) =>
      q.setArchive.run({ runId, archive, detail }),
  };
}

/** Keeps the `host` row of a T3 host current: version, last seen, healthy. */
export function recordHostHealth(db: Db, health: HostHealth): void {
  db.prepare(
    `INSERT INTO host (id, name, kind, t3_version, last_seen_at, healthy, created_at)
     VALUES (@id, @id, 't3', @version, @seen, @healthy, @at)
     ON CONFLICT (id) DO UPDATE SET
       t3_version = coalesce(excluded.t3_version, host.t3_version),
       last_seen_at = coalesce(excluded.last_seen_at, host.last_seen_at),
       healthy = excluded.healthy`,
  ).run({
    id: health.hostId,
    version: health.t3Version,
    seen: health.ok ? health.checkedAt : null,
    healthy: health.ok ? 1 : 0,
    at: health.checkedAt,
  });
}

/**
 * Seeds accounts and targets from a capabilities report. One target per instance and
 * model with default options; refused models never become targets. Existing rows keep their id and `enabled`;
 * harness, family, account and label follow the report, because the cache is what says what an instance is.
 * A new account gets a placeholder label, never one derived as if it were the user's: instance ids and display
 * names mean different accounts on different hosts, and settings join on the label (accounts/store.ts).
 */
export function seedTargets(
  db: Db,
  hostId: string,
  caps: TargetCapability[],
  now: () => Date = () => new Date(),
): {
  accounts: number;
  targets: number;
} {
  const at = now().toISOString();
  const findAccount = db.prepare<[string], { id: string }>(
    'SELECT id FROM account WHERE key_hash = ?',
  );
  const insertAccount = db.prepare(
    `INSERT INTO account (id, key_hash, label, label_source, kind, max_parallel, created_at, updated_at)
     VALUES (@id, @key, @label, 'seeded', @kind, 1, @at, @at)`,
  );
  const touchAccount = db.prepare(
    'UPDATE account SET kind = @kind, updated_at = @at WHERE id = @id',
  );
  const findTarget = db.prepare<[string, string, string], { id: string }>(
    `SELECT id FROM target WHERE host_id = ? AND provider_instance_id = ? AND model = ? AND options_json = '{}'`,
  );
  const insertTarget = db.prepare(
    `INSERT INTO target (id, host_id, account_id, provider_instance_id, harness, model, family, options_json,
                         label, enabled, created_at)
     VALUES (@id, @hostId, @accountId, @instance, @harness, @model, @family, '{}', @label, 1, @at)`,
  );
  const updateTarget = db.prepare(
    `UPDATE target SET account_id = @accountId, harness = @harness, family = @family, label = @label
     WHERE id = @id`,
  );
  let accounts = 0;
  let targets = 0;
  db.transaction(() => {
    for (const cap of caps) {
      let accountId: string | null = null;
      if (cap.accountKey) {
        accountId = findAccount.get(cap.accountKey)?.id ?? null;
        if (accountId) touchAccount.run({ id: accountId, kind: cap.authKind, at });
        else {
          accountId = ulid();
          const label = placeholderLabel(db, hostId, cap.providerInstanceId);
          insertAccount.run({ id: accountId, key: cap.accountKey, label, kind: cap.authKind, at });
          accounts++;
        }
      }
      for (const model of cap.models) {
        const row = {
          hostId,
          accountId,
          instance: cap.providerInstanceId,
          harness: cap.harness,
          model: model.slug,
          family: model.family,
          label: `${hostId} / ${cap.label} / ${model.slug}`,
          at,
        };
        const existing = findTarget.get(hostId, cap.providerInstanceId, model.slug);
        if (existing) updateTarget.run({ ...row, id: existing.id });
        else {
          insertTarget.run({ ...row, id: ulid() });
          targets++;
        }
      }
    }
  })();
  return { accounts, targets };
}
