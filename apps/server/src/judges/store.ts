// AI judge runs on the server (ADR 0019): queue one judge run for one output, hand its job
// to the judge host's runner with signed input URLs, serve those inputs, and turn the judge's reply into a score.
//
// What the judge gets is fixed when the run is queued and written under DATA_DIR/judges/<judge-run-id>/: the brief
// (brief.md), the stripped source (source.untrusted.txt) and the check results (metrics.json). The stills and the
// contact sheet stay where the capture worker put them; the job names them by file name and SHA-256. None of these
// names the output's model, target, host or thread, nor its id: the brief gives a piece id (`judgePieceId`).
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { monotonicFactory } from 'ulid';
import type { ResolvedJudge } from '@artscii/shared/batches';
import { CHECKS } from '@artscii/shared/checks';
import {
  CONTACT_SHEET_INPUT,
  JUDGE_BRIEF_VERSION,
  JUDGE_JOB_KIND,
  METRICS_INPUT,
  SOURCE_INPUT,
  isJudgeInputName,
  judgeJobPayloadSchema,
  type JudgeInput,
  type JudgeJob,
  type JudgeJobPayload,
  type JudgeRunView,
  type JudgeVerdict,
} from '@artscii/shared/judges';
import type { RunHandle } from '@artscii/shared/launcher';
import type { Tier } from '@artscii/shared/prompts';
import type { Family } from '@artscii/shared/runs';
import type { RubricCriterion } from '@artscii/shared/scores';
import type { Db } from '../db/database.ts';
import type { JobQueue } from '../jobs/queue.ts';
import { resolveOutputPath } from '../outputs/storage.ts';
import { countedRun } from '../runs/counted.ts';
import { parseJudgeReply } from './answer.ts';
import { BRIEFS_DIR, composeBrief, judgePieceId, loadBriefTemplate } from './brief.ts';
import type { JudgeInputSigner } from './inputs.ts';
import { stripSource } from './strip.ts';

export const JUDGES_DIR = 'judges';
export const BRIEF_FILE = 'brief.md';
export const RESPONSE_FILE = 'response.json';

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const nextId = monotonicFactory();

/** A refused request, with the status the UI route answers and a message that says what to do. */
export class JudgeError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'JudgeError';
    this.status = status;
  }
}

/** The folder of one judge run: DATA_DIR/judges/<run-id>/. Run ids are ULIDs; anything else is refused. */
export function judgeRunDir(dataDir: string, runId: string): string {
  if (!/^[0-9A-Z]{26}$/.test(runId)) throw new Error(`Unsafe judge run id "${runId}".`);
  return path.join(dataDir, JUDGES_DIR, runId);
}

export interface JudgeStoreOptions {
  db: Db;
  dataDir: string;
  queue: JobQueue;
  signer: JudgeInputSigner;
  now?: () => Date;
  briefsDir?: string;
}

export interface QueueJudgeRun {
  outputId: string;
  judge: ResolvedJudge;
  /** The batch the judge run belongs to, with its settings snapshot (ADR 0009). */
  batchId: string;
  timeoutMs: number;
}

interface OutputRow {
  id: string;
  path: string;
  prompt_version_id: string;
  title: string;
  tier: Tier;
  body: string;
  family: Family;
}

interface JobRow {
  id: string;
  payload_json: string;
}

/** The judged output must be a counted, finished generate run's: a flagged run's output never gets a score. */
const JUDGEABLE = `r.status = 'done' AND r.purpose = 'generate' AND ${countedRun('r')}`;

interface JudgeRunRow {
  run_id: string;
  judge_id: string;
  output_id: string;
  rubric_id: string;
  same_family: number;
  tier: Tier;
  status: string;
}

/**
 * Queries that read judge runs by their own id or by the judged output, and count, rank or queue nothing. Judge runs
 * are never counted as a model's runs. `runsOf` lists the verdicts on one output whose run counted when they were
 * queued; whether that run was flagged since shows where the output is. counted-guard.test.ts lists this function.
 */
function judgeRunQueries(db: Db) {
  return {
    judgeRun: db.prepare<[string], JudgeRunRow>(
      `SELECT jr.run_id, jr.judge_id, jr.output_id, jr.rubric_id, jr.same_family, p.tier, r.status
       FROM judge_run jr
       JOIN run r ON r.id = jr.run_id
       JOIN prompt_version v ON v.id = r.prompt_version_id
       JOIN prompt p ON p.id = v.prompt_id
       WHERE jr.run_id = ?`,
    ),
    // The judge runs of one output, newest first.
    runsOf: db.prepare<
      [string],
      {
        run_id: string;
        label: string;
        brief_version: number;
        rubric_version: number;
        status: string;
        error: string | null;
        same_family: number;
        overall: number | null;
        created_at: string;
      }
    >(
      `SELECT jr.run_id, j.label, jr.brief_version, rb.version AS rubric_version, r.status, r.error,
              jr.same_family, s.overall, jr.created_at
       FROM judge_run jr
       JOIN judge j ON j.id = jr.judge_id
       JOIN rubric rb ON rb.id = jr.rubric_id
       JOIN run r ON r.id = jr.run_id
       LEFT JOIN score s ON s.judge_run_id = jr.run_id
       WHERE jr.output_id = ?
       ORDER BY jr.created_at DESC, jr.run_id DESC`,
    ),
  };
}

export function createJudgeStore(options: JudgeStoreOptions) {
  const { db, dataDir, queue, signer } = options;
  const now = options.now ?? (() => new Date());
  const briefsDir = options.briefsDir ?? BRIEFS_DIR;

  const runs = judgeRunQueries(db);
  const q = {
    output: db.prepare<[string], OutputRow>(
      `SELECT o.id, o.path, r.prompt_version_id, v.title, p.tier, v.body, t.family
       FROM output o
       JOIN run r ON r.id = o.run_id
       JOIN target t ON t.id = r.target_id
       JOIN prompt_version v ON v.id = r.prompt_version_id
       JOIN prompt p ON p.id = v.prompt_id
       WHERE o.id = ? AND ${JUDGEABLE}`,
    ),
    latestRubric: db.prepare<[], { id: string; version: number; criteria_json: string }>(
      'SELECT id, version, criteria_json FROM rubric ORDER BY version DESC LIMIT 1',
    ),
    rubricById: db.prepare<[string], { id: string; version: number; criteria_json: string }>(
      'SELECT id, version, criteria_json FROM rubric WHERE id = ?',
    ),
    // The stills and contact sheet of the output's newest capture job that made stills.
    captures: db.prepare<
      [string, string],
      { kind: string; path: string; sha256: string; bytes: number }
    >(
      `SELECT kind, path, sha256, bytes FROM capture
       WHERE output_id = ? AND kind IN ('still', 'contact-sheet')
         AND job_id = (SELECT job_id FROM capture WHERE output_id = ? AND kind = 'still'
                       ORDER BY created_at DESC, id DESC LIMIT 1)
       ORDER BY kind DESC, path`,
    ),
    captureFile: db.prepare<[string, string], { path: string }>(
      'SELECT path FROM capture WHERE output_id = ? AND sha256 = ?',
    ),
    checks: db.prepare<[string], { check_id: string; status: string; value: number | null }>(
      `SELECT check_id, status, value FROM check_result WHERE output_id = ?
       ORDER BY check_id, created_at DESC, id DESC`,
    ),
    target: db.prepare<
      { hostId: string; instance: string; model: string; options: string },
      { id: string; enabled: number }
    >(
      `SELECT id, enabled FROM target
       WHERE host_id = @hostId AND provider_instance_id = @instance AND model = @model AND options_json = @options`,
    ),
    // The account seeding gave the instance (seedTargets keys it on the default-options target).
    accountOf: db.prepare<{ hostId: string; instance: string }, { account_id: string | null }>(
      `SELECT account_id FROM target WHERE host_id = @hostId AND provider_instance_id = @instance
         AND account_id IS NOT NULL LIMIT 1`,
    ),
    insertTarget: db.prepare(
      `INSERT INTO target (id, host_id, account_id, provider_instance_id, harness, model, family, options_json,
                           label, enabled, created_at)
       VALUES (@id, @hostId, @accountId, @instance, @harness, @model, @family, @options, @label, 1, @at)`,
    ),
    judge: db.prepare<{ targetId: string; rubricId: string; brief: number }, { id: string }>(
      `SELECT id FROM judge WHERE kind = 'ai' AND target_id = @targetId AND rubric_id = @rubricId
         AND brief_version = @brief`,
    ),
    insertJudge: db.prepare(
      `INSERT INTO judge (id, kind, label, rubric_id, brief_version, target_id, created_at)
       VALUES (@id, 'ai', @label, @rubricId, @brief, @targetId, @at)`,
    ),
    insertRun: db.prepare(
      // The judge job sends its target's options (the panel's level), so the run records them.
      `INSERT INTO run (id, batch_id, prompt_version_id, target_id, purpose, mode, web_allowed,
                        subagents_allowed, composed_sha256, status, created_at, options_json)
       VALUES (@id, @batchId, @promptVersionId, @targetId, 'judge', 'agentic', 0, 0, @sha256, 'queued', @at,
               (SELECT options_json FROM target WHERE id = @targetId))`,
    ),
    insertJudgeRun: db.prepare(
      `INSERT INTO judge_run (run_id, judge_id, output_id, rubric_id, brief_version, same_family, created_at)
       VALUES (@runId, @judgeId, @outputId, @rubricId, @brief, @sameFamily, @at)`,
    ),
    turnAt: db.prepare<[string], { id: string }>(
      'SELECT id FROM turn WHERE run_id = ? AND ordinal = 0',
    ),
    insertTurn: db.prepare(
      `INSERT INTO turn (id, run_id, ordinal, kind, message_sha256, t3_run_id, requested_at, completed_at,
                         wall_ms, reported_model, status, error)
       VALUES (@id, @runId, 0, 'initial', @messageSha256, @t3RunId, @requestedAt, @completedAt, @wallMs,
               @reportedModel, @status, @error)`,
    ),
    setRunStatus: db.prepare(
      `UPDATE run SET status = @status, error = @error,
                      t3_archive = CASE WHEN @threadId IS NULL THEN t3_archive ELSE 'pending' END,
                      t3_archive_detail = CASE WHEN @threadId IS NULL THEN t3_archive_detail
                                               ELSE 'not archived yet' END
       WHERE id = @runId`,
    ),
    setRunRunning: db.prepare(
      `UPDATE run SET status = 'running', error = NULL WHERE id = ? AND status IN ('queued', 'running')`,
    ),
    upsertScore: db.prepare(
      `INSERT INTO score (id, output_id, judge_id, rubric_id, judge_run_id, invocation_id, criteria_json, overall,
                          comment, blind, same_family, created_at, updated_at)
       VALUES (@id, @outputId, @judgeId, @rubricId, @judgeRunId, NULL, @criteria, @overall, @comment, 1,
               @sameFamily, @at, @at)
       ON CONFLICT (output_id, judge_id, rubric_id) DO UPDATE SET
         judge_run_id = excluded.judge_run_id, criteria_json = excluded.criteria_json,
         overall = excluded.overall, comment = excluded.comment, blind = 1,
         same_family = excluded.same_family, updated_at = excluded.updated_at`,
    ),
    jobById: db.prepare<[string], JobRow>(
      `SELECT id, payload_json FROM job WHERE id = ? AND kind = '${JUDGE_JOB_KIND}'`,
    ),
  };

  /** The stills first (in time order), then the contact sheet: what the judge looks at before the source. */
  function captureInputs(outputId: string): JudgeInput[] {
    const rows = q.captures
      .all(outputId, outputId)
      .map((r) => ({ ...r, name: path.posix.basename(r.path) }))
      .filter((r) => isJudgeInputName(r.name));
    const stills = rows
      .filter((r) => r.kind === 'still')
      .sort((a, b) => a.name.localeCompare(b.name));
    const sheet = rows.filter((r) => r.name === CONTACT_SHEET_INPUT);
    return [...stills, ...sheet].map((r) => ({ name: r.name, sha256: r.sha256, bytes: r.bytes }));
  }

  function metricsOf(outputId: string): string {
    const seen = new Set<string>();
    const checks: { id: string; status: string; value: number | null; unit: string | null }[] = [];
    for (const row of q.checks.all(outputId)) {
      if (seen.has(row.check_id)) continue;
      seen.add(row.check_id);
      const unit = CHECKS.find((c) => c.id === row.check_id)?.unit ?? null;
      checks.push({ id: row.check_id, status: row.status, value: row.value, unit });
    }
    // Only what the checks measured: no capture host, job or time, which could tell runs apart.
    return `${JSON.stringify({ format: 1, checks }, null, 2)}\n`;
  }

  /** The judge's target: options as the panel resolved them, so a judge's effort is part of its identity. */
  function judgeTarget(judge: ResolvedJudge, at: string): string {
    const options = JSON.stringify(
      Object.fromEntries(Object.entries(judge.options).sort(([a], [b]) => a.localeCompare(b))),
    );
    const key = {
      hostId: judge.hostId,
      instance: judge.providerInstanceId,
      model: judge.model,
      options,
    };
    const existing = q.target.get(key);
    if (existing) {
      if (existing.enabled !== 1) {
        throw new JudgeError(
          409,
          `The judge target ${judge.model} on ${judge.accountLabel} (${judge.hostId}) is disabled. Enable it or change the judge panel in Settings.`,
        );
      }
      return existing.id;
    }
    const id = nextId();
    const level = Object.values(judge.options).join(' ');
    q.insertTarget.run({
      id,
      hostId: judge.hostId,
      accountId:
        q.accountOf.get({ hostId: judge.hostId, instance: judge.providerInstanceId })?.account_id ??
        null,
      instance: judge.providerInstanceId,
      harness: judge.harness,
      model: judge.model,
      family: judge.family,
      options,
      label: `${judge.hostId} / ${judge.accountLabel} / ${judge.model}${level ? ` ${level}` : ''}`,
      at,
    });
    return id;
  }

  function judgeRow(judge: ResolvedJudge, targetId: string, rubricId: string, at: string): string {
    const found = q.judge.get({ targetId, rubricId, brief: JUDGE_BRIEF_VERSION });
    if (found) return found.id;
    const id = nextId();
    const level = Object.values(judge.options).join(' ');
    q.insertJudge.run({
      id,
      label: `${judge.model}${level ? ` ${level}` : ''} on ${judge.accountLabel}`,
      rubricId,
      brief: JUDGE_BRIEF_VERSION,
      targetId,
      at,
    });
    return id;
  }

  /** Queues one judge run for one output. Throws JudgeError when the output cannot be judged yet. */
  function queueJudgeRun(request: QueueJudgeRun): { runId: string; jobId: string } {
    const output = q.output.get(request.outputId);
    if (!output) {
      throw new JudgeError(
        404,
        'No judgeable output with this id: only outputs of finished runs that count can be judged.',
      );
    }
    const rubricRow = q.latestRubric.get();
    if (!rubricRow)
      throw new JudgeError(409, 'No rubric is released, so there is nothing to judge against.');
    const rubric = {
      version: rubricRow.version,
      title: `Rubric v${rubricRow.version}`,
      criteria: JSON.parse(rubricRow.criteria_json) as RubricCriterion[],
    };
    const images = captureInputs(output.id);
    if (!images.some((i) => i.name.startsWith('still-'))) {
      throw new JudgeError(
        409,
        'This output has no stills yet, and a judge looks at the piece first. Wait for the capture worker, then judge it.',
      );
    }
    const file = resolveOutputPath(dataDir, output.path);
    if (!file)
      throw new JudgeError(
        409,
        `The output's file path ${output.path} is outside DATA_DIR/outputs.`,
      );
    let html: string;
    try {
      html = readFileSync(file, 'utf8');
    } catch {
      throw new JudgeError(409, `The output's file ${output.path} is missing under DATA_DIR.`);
    }
    const source = stripSource(html).text;
    const metrics = metricsOf(output.id);
    const inputs: JudgeInput[] = [
      ...images,
      { name: METRICS_INPUT, sha256: sha256(metrics), bytes: Buffer.byteLength(metrics) },
      { name: SOURCE_INPUT, sha256: sha256(source), bytes: Buffer.byteLength(source) },
    ];
    const runId = nextId();
    const brief = composeBrief(loadBriefTemplate(JUDGE_BRIEF_VERSION, briefsDir), {
      pieceId: judgePieceId(runId),
      prompt: { title: output.title, tier: output.tier, body: output.body },
      rubric,
      files: inputs.map((i) => i.name),
    });

    const at = now().toISOString();
    const dir = judgeRunDir(dataDir, runId);
    let jobId = '';
    try {
      db.transaction(() => {
        const targetId = judgeTarget(request.judge, at);
        const judgeId = judgeRow(request.judge, targetId, rubricRow.id, at);
        const sameFamily = request.judge.family === output.family ? 1 : 0;
        q.insertRun.run({
          id: runId,
          batchId: request.batchId,
          promptVersionId: output.prompt_version_id,
          targetId,
          sha256: sha256(brief),
          at,
        });
        q.insertJudgeRun.run({
          runId,
          judgeId,
          outputId: output.id,
          rubricId: rubricRow.id,
          brief: JUDGE_BRIEF_VERSION,
          sameFamily,
          at,
        });
        const payload: JudgeJobPayload = {
          runId,
          hostId: request.judge.hostId,
          outputId: output.id,
          briefVersion: JUDGE_BRIEF_VERSION,
          message: brief,
          target: {
            providerInstanceId: request.judge.providerInstanceId,
            model: request.judge.model,
            options: request.judge.options,
          },
          timeoutMs: request.timeoutMs,
          inputs,
          threadId: null,
          threadLink: null,
        };
        jobId = queue.enqueue(JUDGE_JOB_KIND, judgeJobPayloadSchema.parse(payload));
        // Last inside the transaction: a failed write rolls the rows back. `wx`: a judge run's files never change.
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, BRIEF_FILE), brief, { encoding: 'utf8', flag: 'wx' });
        writeFileSync(path.join(dir, SOURCE_INPUT), source, { encoding: 'utf8', flag: 'wx' });
        writeFileSync(path.join(dir, METRICS_INPUT), metrics, { encoding: 'utf8', flag: 'wx' });
      })();
    } catch (err) {
      rmSync(dir, { recursive: true, force: true });
      throw err;
    }
    return { runId, jobId };
  }

  function parsePayload(row: JobRow): JudgeJobPayload | null {
    try {
      const parsed = judgeJobPayloadSchema.safeParse(JSON.parse(row.payload_json));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  /** The job as a runner gets it: every input with a fresh signed URL for this job only. */
  function toJob(jobId: string, payload: JudgeJobPayload): JudgeJob {
    const at = now().getTime();
    return {
      ...payload,
      jobId,
      inputs: payload.inputs.map((i) => ({ ...i, url: signer.sign(jobId, i.name, at) })),
    };
  }

  /**
   * Takes the oldest queued judge job of a host the limit gate admits. A payload this version cannot read fails
   * instead of running.
   */
  function claim(workerId: string, hostId: string): JudgeJob | null {
    for (;;) {
      const claimed = queue.claim(workerId, { kinds: [JUDGE_JOB_KIND], hostId });
      if (!claimed) return null;
      const parsed = judgeJobPayloadSchema.safeParse(claimed.payload);
      if (parsed.success) {
        q.setRunRunning.run(parsed.data.runId);
        return toJob(claimed.id, parsed.data);
      }
      queue.fail(
        claimed.id,
        workerId,
        `The judge job's payload does not match this version of ArtSCII (${parsed.error.issues[0]?.message ?? 'invalid'}). Queue the judge run again.`,
      );
    }
  }

  /** A judge job this worker already holds, handed back as a fresh claim would be. */
  function heldJob(jobId: string): JudgeJob | null {
    const row = q.jobById.get(jobId);
    const payload = row ? parsePayload(row) : null;
    return payload ? toJob(jobId, payload) : null;
  }

  function payloadOf(jobId: string): JudgeJobPayload {
    const row = q.jobById.get(jobId);
    const payload = row ? parsePayload(row) : null;
    if (!payload)
      throw new JudgeError(409, `Job ${jobId} is not a judge job this version can read.`);
    return payload;
  }

  /**
   * One staged input of one judge job, after the signature and the name check. The caller has checked that the
   * job is the token's host's. Returns null with the status to answer when something does not hold.
   */
  function readInput(
    jobId: string,
    name: string,
    exp: unknown,
    sig: unknown,
  ):
    | { ok: true; bytes: Buffer; contentType: string }
    | { ok: false; status: number; error: string } {
    const verdict = signer.verify(jobId, name, exp, sig, now().getTime());
    if (!verdict.ok) {
      return {
        ok: false,
        status: 403,
        error: `This input URL is ${verdict.reason === 'expired' ? 'expired' : 'not valid for this job'}; claim the job again for fresh ones.`,
      };
    }
    const payload = payloadOf(jobId);
    const input = payload.inputs.find((i) => i.name === name);
    if (!input) return { ok: false, status: 404, error: `Job ${jobId} names no input ${name}.` };
    let file: string | null;
    if (name === SOURCE_INPUT || name === METRICS_INPUT) {
      file = path.join(judgeRunDir(dataDir, payload.runId), name);
    } else {
      const row = q.captureFile.get(payload.outputId, input.sha256);
      file =
        row && path.posix.basename(row.path) === name ? resolveOutputPath(dataDir, row.path) : null;
    }
    let bytes: Buffer;
    try {
      if (!file) throw new Error('no file');
      bytes = readFileSync(file);
    } catch {
      return {
        ok: false,
        status: 410,
        error: `The input ${name} is gone from DATA_DIR; queue the judge run again.`,
      };
    }
    if (sha256(bytes) !== input.sha256) {
      return {
        ok: false,
        status: 410,
        error: `The input ${name} changed since the judge run was queued; queue it again.`,
      };
    }
    const contentType = name.endsWith('.png')
      ? 'image/png'
      : name.endsWith('.json')
        ? 'application/json'
        : 'text/plain; charset=utf-8';
    return { ok: true, bytes, contentType };
  }

  function writeResponse(runId: string, body: object): void {
    const dir = judgeRunDir(dataDir, runId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, RESPONSE_FILE), `${JSON.stringify(body, null, 2)}\n`, 'utf8');
  }

  /**
   * Stores a judge's reply: the turn, the run's status, and a score when the reply is a valid answer. Idempotent:
   * a reply delivered again after a lost answer finds the turn and changes nothing. An invalid answer fails the
   * judge run with what was wrong; the job is still done, because asking again would spend another turn.
   */
  function deliver(
    jobId: string,
    handle: RunHandle,
    reply: string,
    reportedModel: string | null,
  ): JudgeVerdict {
    const payload = payloadOf(jobId);
    const run = runs.judgeRun.get(payload.runId);
    if (!run)
      throw new JudgeError(409, `Judge run ${payload.runId} has a job but no judge_run row.`);
    if (q.turnAt.get(payload.runId)) return { stored: 'already' };
    const rubricRow = q.rubricById.get(run.rubric_id)!;
    const rubric = {
      version: rubricRow.version,
      title: `Rubric v${rubricRow.version}`,
      criteria: JSON.parse(rubricRow.criteria_json) as RubricCriterion[],
    };
    const parsed = parseJudgeReply(reply, {
      pieceId: judgePieceId(payload.runId),
      rubric,
      tier: run.tier,
    });
    const at = now().toISOString();
    db.transaction(() => {
      q.insertTurn.run({
        id: nextId(),
        runId: payload.runId,
        messageSha256: sha256(payload.message),
        t3RunId: handle.turn.t3RunId,
        requestedAt: handle.turn.requestedAt,
        completedAt: at,
        wallMs: Math.max(0, Date.parse(at) - Date.parse(handle.turn.requestedAt)),
        reportedModel,
        status: parsed.ok ? 'done' : 'failed',
        error: parsed.ok ? null : parsed.error,
      });
      q.setRunStatus.run({
        runId: payload.runId,
        status: parsed.ok ? 'done' : 'failed',
        error: parsed.ok ? null : parsed.error,
        threadId: handle.threadId,
      });
      if (parsed.ok) {
        q.upsertScore.run({
          id: nextId(),
          outputId: run.output_id,
          judgeId: run.judge_id,
          rubricId: run.rubric_id,
          judgeRunId: payload.runId,
          criteria: JSON.stringify(parsed.criteria),
          overall: parsed.overall,
          comment: parsed.answer.comment || null,
          sameFamily: run.same_family,
          at,
        });
      }
      writeResponse(payload.runId, {
        format: 1,
        runId: payload.runId,
        outputId: run.output_id,
        receivedAt: at,
        valid: parsed.ok,
        error: parsed.ok ? null : parsed.error,
        answer: parsed.ok ? parsed.answer : null,
        overall: parsed.ok ? parsed.overall : null,
        reply,
      });
    })();
    return parsed.ok
      ? { stored: 'scored', overall: parsed.overall }
      : { stored: 'invalid', error: parsed.error };
  }

  /** A judge turn that ended without a reply (failed, abandoned, needs-approval), unless one is stored already. */
  function recordFailure(
    jobId: string,
    handle: RunHandle | null,
    status: 'failed' | 'abandoned' | 'needs-approval',
    error: string,
  ): void {
    const payload = payloadOf(jobId);
    const at = now().toISOString();
    db.transaction(() => {
      if (q.turnAt.get(payload.runId)) return;
      const requestedAt = handle?.turn.requestedAt ?? at;
      q.insertTurn.run({
        id: nextId(),
        runId: payload.runId,
        messageSha256: sha256(payload.message),
        t3RunId: handle?.turn.t3RunId ?? null,
        requestedAt,
        completedAt: at,
        wallMs: Math.max(0, Date.parse(at) - Date.parse(requestedAt)),
        reportedModel: null,
        status,
        error,
      });
      q.setRunStatus.run({
        runId: payload.runId,
        status,
        error,
        threadId: handle?.threadId ?? null,
      });
    })();
  }

  function runsOf(outputId: string): JudgeRunView[] {
    return runs.runsOf.all(outputId).map((r) => ({
      runId: r.run_id,
      judgeLabel: r.label,
      briefVersion: r.brief_version,
      rubricVersion: r.rubric_version,
      status: r.status,
      error: r.error,
      sameFamily: r.same_family === 1,
      overall: r.overall,
      createdAt: r.created_at,
    }));
  }

  return { queueJudgeRun, claim, heldJob, payloadOf, readInput, deliver, recordFailure, runsOf };
}

export type JudgeStore = ReturnType<typeof createJudgeStore>;
