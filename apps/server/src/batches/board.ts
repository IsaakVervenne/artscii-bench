// What the run board shows: T3 hosts, the latest launched batches with every run, and the runs whose T3 thread
// still has to be archived by hand (ADR 0001).
import { versionLabel } from '@artscii/shared/prompts';
import { MANUAL_HOST_ID, type Family, type Purpose, type RunStatus } from '@artscii/shared/runs';
import type { JobStatus } from '@artscii/shared/launcher';
import type {
  ArchivePendingRun,
  BoardBatch,
  BoardHost,
  BoardRun,
  BoardSnapshot,
} from '@artscii/shared/batches';
import type { RunWait } from '@artscii/shared/limits';
import type { Db } from '../db/database.ts';
import { overrideMarks } from '../limits/override.ts';
import { countedRun, fakeRun } from '../runs/counted.ts';

/** How many batches the board shows, newest first. */
export const BOARD_BATCHES = 10;

interface HostRow {
  id: string;
  name: string;
  healthy: number | null;
  last_seen_at: string | null;
  t3_version: string | null;
}

interface BatchRow {
  id: string;
  created_at: string;
  note: string | null;
  preset_name: string | null;
}

interface RunRow {
  id: string;
  batch_id: string;
  purpose: Purpose;
  status: RunStatus;
  error: string | null;
  t3_thread_id: string | null;
  t3_thread_link: string | null;
  created_at: string;
  slug: string;
  version: number;
  target_label: string;
  model: string;
  family: Family;
  host_id: string;
  repeat: number;
  output_id: string | null;
  judged_output_id: string | null;
  judge_overall: number | null;
  options_json: string | null;
  late_at: string | null;
  late_wall_ms: number | null;
}

interface JobRow {
  run_id: string;
  status: JobStatus;
  attempts: number;
  claimed_by: string | null;
  error: string | null;
}

interface PendingRow {
  id: string;
  batch_id: string;
  purpose: Purpose;
  status: RunStatus;
  t3_thread_id: string | null;
  t3_thread_link: string | null;
  detail: string | null;
  slug: string;
  version: number;
  target_label: string;
  host_id: string;
}

const jobsOf = (kind: 'run' | 'judge') =>
  `SELECT json_extract(payload_json, '$.runId') AS run_id, status, attempts, claimed_by, error, created_at, id
   FROM job
   WHERE kind = '${kind}' AND json_extract(payload_json, '$.runId') IN (SELECT value FROM json_each(@ids))`;

/**
 * Every job of the board's runs (`@ids`, a JSON array of run ids), oldest first: a generate run's through the
 * job_run index, a judge run's through job_judge. A subquery per run scanned every job (job_open_run covers
 * only open jobs) and parsed each payload, which holds the whole composed prompt: 17 s at 1600 runs and 20 000 old
 * jobs, on the synchronous database the board reads every second. A join on a ranked CTE was no better, because
 * SQLite indexed the CTE on the rank instead of the run id. One SELECT per kind, because a partial index serves only
 * a query that names its own `kind = '...'` condition; `kind IN ('run', 'judge')` scans the table (board.test.ts
 * checks the plan).
 */
export const LATEST_JOBS_SQL = `${jobsOf('run')} UNION ALL ${jobsOf('judge')} ORDER BY created_at, id`;

/** A run whose job failed for good never reaches a final run status by itself; the board shows it as failed. */
function boardStatus(
  row: RunRow,
  job: JobRow | undefined,
): { status: RunStatus; error: string | null } {
  const open = row.status === 'queued' || row.status === 'running';
  if (open && job?.status === 'failed') {
    return { status: 'failed', error: job.error ?? row.error };
  }
  return { status: row.status, error: row.error ?? (open ? (job?.error ?? null) : null) };
}

export interface BoardOptions {
  /** The last health problem the server saw for a host, to say why it is offline. */
  hostProblem?: (hostId: string) => string | null;
  now?: () => Date;
  batches?: number;
  /** Why each queued run job waits, by run id (the limit gate's `waits`). */
  waits?: () => ReadonlyMap<string, RunWait>;
}

export function boardSnapshot(db: Db, options: BoardOptions = {}): BoardSnapshot {
  const now = options.now ?? (() => new Date());
  const hostProblem = options.hostProblem ?? (() => null);

  const hosts: BoardHost[] = db
    .prepare<[], HostRow>(
      `SELECT id, name, healthy, last_seen_at, t3_version FROM host WHERE kind = 't3' ORDER BY name`,
    )
    .all()
    .map((h) => ({
      id: h.id,
      name: h.name,
      healthy: h.healthy === null ? null : h.healthy === 1,
      lastSeenAt: h.last_seen_at,
      t3Version: h.t3_version,
      problem: h.healthy === 0 ? hostProblem(h.id) : null,
    }));

  // Fake runs are flagged so they never count (runs/counted.ts), but the board is where they are watched, so it
  // adds them back. A run flagged as entered by mistake stays off the board.
  const batchRows = db
    .prepare<[string, number], BatchRow>(
      `SELECT b.id, b.created_at, b.note, p.name AS preset_name
       FROM batch b
       LEFT JOIN preset p ON p.id = b.preset_id
       WHERE EXISTS (SELECT 1 FROM run r JOIN target t ON t.id = r.target_id
                     WHERE r.batch_id = b.id AND t.host_id <> ? AND (${countedRun('r')} OR ${fakeRun('r')}))
       ORDER BY b.created_at DESC, b.id DESC
       LIMIT ?`,
    )
    .all(MANUAL_HOST_ID, options.batches ?? BOARD_BATCHES);

  const runRows =
    batchRows.length === 0
      ? []
      : db
          .prepare<[string], RunRow>(
            `SELECT r.id, r.batch_id, r.purpose, r.status, r.error, r.t3_thread_id, r.t3_thread_link,
                    r.created_at, p.slug, v.version, t.label AS target_label, t.model, t.family, t.host_id,
                    r.options_json,
                    ROW_NUMBER() OVER (PARTITION BY r.batch_id, r.purpose, r.prompt_version_id, r.target_id
                                       ORDER BY r.created_at, r.id) AS repeat,
                    (SELECT o.id FROM output o WHERE o.run_id = r.id AND o.round = 0
                     ORDER BY o.created_at LIMIT 1) AS output_id,
                    jr.output_id AS judged_output_id, s.overall AS judge_overall,
                    t0.collected_late_at AS late_at, t0.wall_ms AS late_wall_ms
             FROM run r
             JOIN prompt_version v ON v.id = r.prompt_version_id
             JOIN prompt p ON p.id = v.prompt_id
             JOIN target t ON t.id = r.target_id
             LEFT JOIN turn t0 ON t0.run_id = r.id AND t0.ordinal = 0
             LEFT JOIN judge_run jr ON jr.run_id = r.id
             LEFT JOIN score s ON s.judge_run_id = r.id
             WHERE r.batch_id IN (SELECT value FROM json_each(?)) AND (${countedRun('r')} OR ${fakeRun('r')})
             ORDER BY p.slug, v.version, t.label, r.created_at, r.id`,
          )
          .all(JSON.stringify(batchRows.map((b) => b.id)));

  const latestJob = new Map<string, JobRow>();
  if (runRows.length > 0) {
    const jobs = db
      .prepare<{ ids: string }, JobRow>(LATEST_JOBS_SQL)
      .all({ ids: JSON.stringify(runRows.map((r) => r.id)) });
    // Oldest first, so the last one written per run is its latest.
    for (const j of jobs) latestJob.set(j.run_id, j);
  }

  const waits = runRows.some((r) => r.status === 'queued')
    ? (options.waits?.() ?? new Map<string, RunWait>())
    : new Map<string, RunWait>();
  const marks = overrideMarks(
    db,
    runRows.map((r) => r.id),
  );
  const runsByBatch = new Map<string, BoardRun[]>();
  for (const row of runRows) {
    const job = latestJob.get(row.id);
    const { status, error } = boardStatus(row, job);
    const run: BoardRun = {
      id: row.id,
      purpose: row.purpose,
      promptLabel: versionLabel(row.slug, row.version),
      targetLabel: row.target_label,
      hostId: row.host_id,
      model: row.model,
      family: row.family,
      options:
        row.options_json === null ? null : (JSON.parse(row.options_json) as Record<string, string>),
      repeat: row.repeat,
      status,
      error,
      threadId: row.t3_thread_id,
      threadLink: row.t3_thread_link,
      job: job
        ? {
            status: job.status,
            attempts: job.attempts,
            claimedBy: job.claimed_by,
            error: job.error,
          }
        : null,
      outputId: row.output_id,
      judge:
        row.judged_output_id === null
          ? null
          : { outputId: row.judged_output_id, overall: row.judge_overall },
      createdAt: row.created_at,
      wait: status === 'queued' ? (waits.get(row.id) ?? null) : null,
      startAnyway: status === 'queued' ? (marks.pending.get(row.id) ?? null) : null,
      startedOverLimit: marks.started.get(row.id) ?? null,
      finishedLate:
        row.late_at === null ? null : { collectedAt: row.late_at, wallMs: row.late_wall_ms },
    };
    const list = runsByBatch.get(row.batch_id) ?? [];
    list.push(run);
    runsByBatch.set(row.batch_id, list);
  }

  const batches: BoardBatch[] = batchRows.map((b) => {
    const runs = runsByBatch.get(b.id) ?? [];
    const counts: BoardBatch['counts'] = {};
    for (const r of runs) counts[r.status] = (counts[r.status] ?? 0) + 1;
    return {
      id: b.id,
      createdAt: b.created_at,
      note: b.note,
      presetName: b.preset_name,
      counts,
      runs,
    };
  });

  const pending: ArchivePendingRun[] = db
    .prepare<[], PendingRow>(
      `SELECT r.id, r.batch_id, r.purpose, r.status, r.t3_thread_id, r.t3_thread_link,
                  r.t3_archive_detail AS detail, p.slug, v.version, t.label AS target_label, t.host_id
           FROM run r
           JOIN prompt_version v ON v.id = r.prompt_version_id
           JOIN prompt p ON p.id = v.prompt_id
           JOIN target t ON t.id = r.target_id
           WHERE r.t3_archive = 'pending' AND ${countedRun('r')}
           ORDER BY r.created_at, r.id`,
    )
    .all()
    .map((r) => ({
      runId: r.id,
      batchId: r.batch_id,
      purpose: r.purpose,
      promptLabel: versionLabel(r.slug, r.version),
      targetLabel: r.target_label,
      hostId: r.host_id,
      status: r.status,
      threadId: r.t3_thread_id,
      threadLink: r.t3_thread_link,
      detail: r.detail,
    }));

  return {
    generatedAt: now().toISOString(),
    hosts,
    batches,
    archivePending: pending,
  };
}

export type ArchivedByHandResult =
  { ok: true } | { ok: false; statusCode: 404 | 409; error: string };

/**
 * The user archived the thread in T3 by hand: the run leaves the list. Only a run that is pending changes, so a
 * double click or a stale page cannot overwrite what a runner recorded since.
 */
export function markArchivedByHand(db: Db, runId: string): ArchivedByHandResult {
  const changed = db
    .prepare(
      `UPDATE run SET t3_archive = 'archived-by-hand', t3_archive_detail = NULL
       WHERE id = ? AND t3_archive = 'pending'`,
    )
    .run(runId).changes;
  if (changed === 1) return { ok: true };
  const exists =
    db.prepare<[string], { one: 1 }>('SELECT 1 AS one FROM run WHERE id = ?').get(runId) !==
    undefined;
  return exists
    ? {
        ok: false,
        statusCode: 409,
        error: 'This run is not waiting to be archived any more. Reload the board.',
      }
    : { ok: false, statusCode: 404, error: 'There is no run with this id. Reload the board.' };
}
