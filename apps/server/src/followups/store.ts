// Follow-ups in the database: what a follow-up continues from, queueing one for a T3 thread, storing the
// turn and output it produced, and the history of a run. A follow-up never changes `run.status`: that is how
// the first turn ended, and the results count a run's round-0 output by it, so a failed follow-up must not take
// the original answer out of the chart.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ulid } from 'ulid';
import {
  composeFollowUp,
  FOLLOWUP_FOOTER_VERSION,
  type FollowUpJobPayload,
  type HistoryTurn,
  type PendingFollowUp,
  type RunHistory,
} from '@artscii/shared/followups';
import { versionLabel, type Mode } from '@artscii/shared/prompts';
import type {
  CollectedVia,
  Extraction,
  Family,
  HostKind,
  OutputSource,
  Purpose,
  RunStatus,
  TurnKind,
  TurnStatus,
} from '@artscii/shared/runs';
import type { Db } from '../db/database.ts';
import { flagFromDb } from '../runs/prompt-version.ts';
import type { JobQueue } from '../jobs/queue.ts';
import { overrideMarks } from '../limits/override.ts';
import {
  outputRelativePath,
  removeOutputDir,
  resolveOutputPath,
  writeOutputFiles,
  type OutputMeta,
} from '../outputs/storage.ts';

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** A follow-up ArtSCII refuses before storing or queueing anything, with the HTTP status. */
export class FollowUpError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'FollowUpError';
    this.statusCode = statusCode;
  }
}

interface RunRow {
  id: string;
  batch_id: string;
  purpose: Purpose;
  mode: Mode;
  web_allowed: number;
  subagents_allowed: number;
  solid_backing_allowed: number | null;
  composed_sha256: string;
  status: RunStatus;
  t3_thread_id: string | null;
  t3_thread_link: string | null;
  slug: string;
  version: number;
  prompt_sha256: string;
  target_id: string;
  host_id: string;
  host_kind: HostKind;
  account_id: string | null;
  provider_instance_id: string | null;
  harness: string | null;
  model: string;
  family: Family;
}

interface OutputRow {
  id: string;
  run_id: string;
  round: number;
  path: string;
  sha256: string;
}

interface TurnRow {
  ordinal: number;
  kind: TurnKind;
  status: TurnStatus;
  error: string | null;
  requested_at: string;
  completed_at: string | null;
  followup_text: string | null;
  output_id: string | null;
  round: number | null;
  source: OutputSource | null;
  parent_output_id: string | null;
  output_created_at: string | null;
}

interface JobRow {
  id: string;
  status: string;
  payload_json: string;
  error: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * The one run a follow-up or a history view names, by id. It counts nothing (AGENTS.md: countedRun is for
 * queries that count, rank or queue runs; counted-guard.test.ts lists this function).
 */
export function readRun(db: Db, runId: string): RunRow | undefined {
  return db
    .prepare<[string], RunRow>(
      `SELECT r.id, r.batch_id, r.purpose, r.mode, r.web_allowed, r.subagents_allowed,
              r.solid_backing_allowed, r.composed_sha256,
              r.status, r.t3_thread_id, r.t3_thread_link, p.slug, pv.version, pv.sha256 AS prompt_sha256,
              t.id AS target_id, t.host_id, h.kind AS host_kind, t.account_id, t.provider_instance_id,
              t.harness, t.model, t.family
       FROM run r
       JOIN prompt_version pv ON pv.id = r.prompt_version_id
       JOIN prompt p ON p.id = pv.prompt_id
       JOIN target t ON t.id = r.target_id
       JOIN host h ON h.id = t.host_id
       WHERE r.id = ?`,
    )
    .get(runId);
}

function prepareFollowUpQueries(db: Db) {
  return {
    output: db.prepare<[string], OutputRow>(
      'SELECT id, run_id, round, path, sha256 FROM output WHERE id = ?',
    ),
    latestOutput: db.prepare<[string], OutputRow>(
      `SELECT id, run_id, round, path, sha256 FROM output WHERE run_id = ?
       ORDER BY round DESC, created_at DESC, id DESC LIMIT 1`,
    ),
    turns: db.prepare<[string], TurnRow>(
      `SELECT tu.ordinal, tu.kind, tu.status, tu.error, tu.requested_at, tu.completed_at, tu.followup_text,
              o.id AS output_id, o.round, o.source, o.parent_output_id, o.created_at AS output_created_at
       FROM turn tu
       LEFT JOIN output o ON o.turn_id = tu.id
       WHERE tu.run_id = ?
       ORDER BY tu.ordinal`,
    ),
    turnAt: db.prepare<[string, number], { id: string; t3_run_id: string | null }>(
      'SELECT id, t3_run_id FROM turn WHERE run_id = ? AND ordinal = ?',
    ),
    maxTurn: db.prepare<[string], { n: number | null }>(
      'SELECT max(ordinal) AS n FROM turn WHERE run_id = ?',
    ),
    // Through job_followup_run and job_open_run: the expressions match those indexes.
    followUpJobs: db.prepare<[string], JobRow>(
      `SELECT id, status, payload_json, error, created_at, updated_at FROM job
       WHERE kind = 'followup' AND json_extract(payload_json, '$.runId') = ?
       ORDER BY created_at, id`,
    ),
    openRunJob: db.prepare<[string], { id: string }>(
      `SELECT id FROM job
       WHERE kind = 'run' AND status IN ('queued', 'claimed') AND json_extract(payload_json, '$.runId') = ?`,
    ),
    insertTurn: db.prepare(
      `INSERT INTO turn (id, run_id, ordinal, kind, message_sha256, t3_run_id, requested_at, completed_at,
                         wall_ms, reported_model, status, error, followup_text)
       VALUES (@id, @runId, @ordinal, 'followup', @messageSha256, @t3RunId, @requestedAt, @completedAt,
               @wallMs, @reportedModel, @status, @error, @text)`,
    ),
    insertOutput: db.prepare(
      `INSERT INTO output (id, run_id, turn_id, parent_output_id, round, source, extraction, warnings_json,
                           sha256, bytes, path, created_at)
       VALUES (@id, @runId, @turnId, @parentId, @round, 'followup', @extraction, @warnings, @sha256, @bytes,
               @path, @createdAt)`,
    ),
    setArchive: db.prepare(
      'UPDATE run SET t3_archive = @archive, t3_archive_detail = @detail WHERE id = @runId',
    ),
  };
}

type Queries = ReturnType<typeof prepareFollowUpQueries>;

function parsePayload(row: JobRow): FollowUpJobPayload | null {
  try {
    return JSON.parse(row.payload_json) as FollowUpJobPayload;
  } catch {
    return null;
  }
}

/** The answer of a follow-up turn, from the T3 collection rules or a manual paste. */
export type FollowUpAnswer =
  | { ok: true; html: string; extraction: Extraction; warnings: string[] }
  | {
      ok: false;
      status: Extract<TurnStatus, 'failed' | 'abandoned' | 'needs-approval'>;
      error: string;
    };

export interface StoreTurnArgs {
  runId: string;
  ordinal: number;
  parentOutputId: string;
  parentRound: number;
  text: string;
  message: string;
  footerVersion: number;
  t3RunId: string | null;
  requestedAt: string;
  reportedModel: string | null;
  answer: FollowUpAnswer;
  collectedVia?: CollectedVia;
}

export interface FollowUpStoreOptions {
  db: Db;
  dataDir: string;
  now?: () => Date;
}

export function createFollowUpStore(options: FollowUpStoreOptions) {
  const { db, dataDir } = options;
  const now = options.now ?? (() => new Date());
  const q: Queries = prepareFollowUpQueries(db);

  function runOf(runId: string): RunRow {
    const run = readRun(db, runId);
    if (!run)
      throw new FollowUpError(404, 'No run with this id. Open the output from the run list.');
    return run;
  }

  /** The turn number a new follow-up takes: past every turn and every follow-up job, so none is used twice. */
  function nextOrdinal(runId: string): number {
    let max = q.maxTurn.get(runId)?.n ?? 0;
    for (const row of q.followUpJobs.all(runId)) {
      const ordinal = parsePayload(row)?.ordinal;
      if (typeof ordinal === 'number' && ordinal > max) max = ordinal;
    }
    return max + 1;
  }

  /** Why no follow-up can go out on this run now, or null. */
  function blocked(run: RunRow, latest: OutputRow | undefined): string | null {
    if (run.purpose !== 'generate') {
      return `Only runs that generate a piece take follow-ups; this is a ${run.purpose} run.`;
    }
    if (!latest) return 'This run has no output yet, so there is nothing to follow up on.';
    if (run.host_kind === 'manual') return null;
    if (q.openRunJob.get(run.id) || run.status === 'queued' || run.status === 'running') {
      return "The run's first turn has not ended yet. Wait for it on the run board.";
    }
    if (!run.t3_thread_id) {
      return 'The run has no T3 thread to continue. Launch a new run instead.';
    }
    const open = q.followUpJobs
      .all(run.id)
      .find((j) => j.status === 'queued' || j.status === 'claimed');
    if (open) {
      return `A follow-up (turn ${parsePayload(open)?.ordinal ?? '?'}) is on its way. Wait until it ends.`;
    }
    return null;
  }

  /** The run and parent a follow-up on `outputId` continues from; refuses anything but the latest output. */
  function context(outputId: string) {
    const parent = q.output.get(outputId);
    if (!parent) throw new FollowUpError(404, 'No output with this id. Open it from the run list.');
    const run = runOf(parent.run_id);
    const latest = q.latestOutput.get(run.id);
    const why = blocked(run, latest);
    if (why) throw new FollowUpError(409, why);
    if (latest!.id !== parent.id) {
      throw new FollowUpError(
        409,
        `Follow-ups continue from the run's latest output, round ${latest!.round}. Open that one and send the ` +
          'follow-up from there.',
      );
    }
    return { run, parent };
  }

  function history(runId: string): RunHistory {
    const run = runOf(runId);
    const turns: HistoryTurn[] = q.turns.all(runId).map((t) => ({
      ordinal: t.ordinal,
      kind: t.kind,
      status: t.status,
      error: t.error,
      requestedAt: t.requested_at,
      completedAt: t.completed_at,
      text: t.followup_text,
      output:
        t.output_id === null
          ? null
          : {
              id: t.output_id,
              round: t.round!,
              source: t.source!,
              parentOutputId: t.parent_output_id,
              createdAt: t.output_created_at!,
            },
    }));
    const stored = new Set(turns.map((t) => t.ordinal));
    const followUps: PendingFollowUp[] = [];
    for (const row of q.followUpJobs.all(runId)) {
      const payload = parsePayload(row);
      if (!payload || stored.has(payload.ordinal)) continue;
      if (row.status !== 'queued' && row.status !== 'claimed' && row.status !== 'failed') continue;
      followUps.push({
        jobId: row.id,
        ordinal: payload.ordinal,
        status: row.status,
        text: payload.text,
        error: row.error,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      });
    }
    const latest = q.latestOutput.get(runId);
    return {
      runId,
      hostKind: run.host_kind,
      mode: run.mode,
      runStatus: run.status,
      threadLink: run.t3_thread_link,
      turns,
      followUps,
      latestOutputId: latest?.id ?? null,
      blocked: blocked(run, latest),
      startedOverLimit: overrideMarks(db, [runId]).started.get(runId) ?? null,
    };
  }

  /** Queues a follow-up for a T3 run's thread; the runner on the run's host sends it. */
  function queue(jobs: JobQueue, outputId: string, text: string) {
    const { run, parent } = context(outputId);
    if (run.host_kind !== 't3') {
      throw new FollowUpError(
        409,
        'This is a manual run: copy the follow-up to the model yourself and paste its answer.',
      );
    }
    const message = composeFollowUp(text, run.mode, parent.round);
    const payload: FollowUpJobPayload = {
      runId: run.id,
      hostId: run.host_id,
      threadId: run.t3_thread_id!,
      ordinal: nextOrdinal(run.id),
      parentOutputId: parent.id,
      parentRound: parent.round,
      text: text.trim(),
      message,
      footerVersion: FOLLOWUP_FOOTER_VERSION,
    };
    try {
      const jobId = jobs.enqueue('followup', payload);
      return { runId: run.id, jobId, ordinal: payload.ordinal };
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        throw new FollowUpError(
          409,
          'A follow-up for this run is already queued. Wait until it ends.',
        );
      }
      throw err;
    }
  }

  /**
   * Stores a follow-up turn and, when it has an answer, its output: `source = followup`, one round past the
   * parent, linked to it. Idempotent per run and turn, like the first-turn delivery: a job delivered again by
   * the next claim finds its turn and changes nothing. Files are written last and with `wx`, so a failed write
   * rolls the rows back and an output file is never overwritten.
   */
  function storeTurn(args: StoreTurnArgs): {
    result: 'stored' | 'already';
    outputId: string | null;
  } {
    const run = runOf(args.runId);
    const at = now().toISOString();
    let writtenDir = null as string | null;
    let result: { result: 'stored' | 'already'; outputId: string | null } = {
      result: 'stored',
      outputId: null,
    };
    try {
      db.transaction(() => {
        const existing = q.turnAt.get(args.runId, args.ordinal);
        if (existing) {
          if (existing.t3_run_id && args.t3RunId && existing.t3_run_id !== args.t3RunId) {
            throw new Error(
              `Turn ${args.ordinal} of run ${args.runId} is stored for T3 run ${existing.t3_run_id}, not ` +
                `${args.t3RunId}; look at the thread in T3.`,
            );
          }
          result = { result: 'already', outputId: null };
          return;
        }
        const turnId = ulid();
        const a = args.answer;
        q.insertTurn.run({
          id: turnId,
          runId: args.runId,
          ordinal: args.ordinal,
          messageSha256: sha256(args.message),
          t3RunId: args.t3RunId,
          requestedAt: args.requestedAt,
          completedAt: at,
          wallMs: Math.max(0, Date.parse(at) - Date.parse(args.requestedAt)),
          reportedModel: args.reportedModel,
          status: a.ok ? 'done' : a.status,
          error: a.ok ? null : a.error,
          text: args.text,
        });
        if (!a.ok) return;

        const outputId = ulid();
        const round = args.parentRound + 1;
        const relativePath = outputRelativePath(run.slug, run.version, run.id, outputId);
        const bytes = Buffer.byteLength(a.html, 'utf8');
        const outputSha = sha256(a.html);
        q.insertOutput.run({
          id: outputId,
          runId: run.id,
          turnId,
          parentId: args.parentOutputId,
          round,
          extraction: a.extraction,
          warnings: JSON.stringify(a.warnings),
          sha256: outputSha,
          bytes,
          path: relativePath,
          createdAt: at,
        });
        const meta: OutputMeta = {
          format: 1,
          outputId,
          runId: run.id,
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
            ordinal: args.ordinal,
            kind: 'followup',
            requestedAt: args.requestedAt,
            completedAt: at,
          },
          output: {
            round,
            source: 'followup',
            extraction: a.extraction,
            warnings: a.warnings,
            sha256: outputSha,
            bytes,
            createdAt: at,
          },
          ...(args.collectedVia ? { collectedVia: args.collectedVia } : {}),
          followUp: {
            parentOutputId: args.parentOutputId,
            text: args.text,
            footerVersion: args.footerVersion,
          },
        };
        writtenDir = writeOutputFiles(dataDir, relativePath, a.html, meta);
        result = { result: 'stored', outputId };
      })();
    } catch (err) {
      if (writtenDir) removeOutputDir(writtenDir);
      throw err;
    }
    return result;
  }

  /** The parent file, read back from DATA_DIR for staging; null when the row or file is missing. */
  function parentFile(outputId: string): { html: string; sha256: string } | null {
    const row = q.output.get(outputId);
    if (!row) return null;
    const file = resolveOutputPath(dataDir, row.path);
    if (!file) return null;
    try {
      return { html: readFileSync(file, 'utf8'), sha256: row.sha256 };
    } catch {
      return null;
    }
  }

  return {
    context,
    history,
    queue,
    storeTurn,
    parentFile,
    nextOrdinal,
    hasTurn: (runId: string, ordinal: number) => q.turnAt.get(runId, ordinal) !== undefined,
    setArchive: (runId: string, archive: string, detail: string | null) =>
      q.setArchive.run({ runId, archive, detail }),
  };
}

export type FollowUpStore = ReturnType<typeof createFollowUpStore>;
