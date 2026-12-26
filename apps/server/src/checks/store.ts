// The server side of the automated checks (ADR 0014): static checks on the stored HTML, check jobs for the
// capture worker's runtime checks, and the `check_result` rows both leave. Rows are only ever added; the newest
// row per output and check is the current result, and a re-run adds rows with the current version.
import { readFileSync } from 'node:fs';
import { ulid } from 'ulid';
import {
  CHECK_JOB_KIND,
  CHECKS,
  DEFAULT_CHECK_PLAN,
  HARD_CHECK_IDS,
  RUNTIME_CHECK_IDS,
  STATIC_CHECK_IDS,
  applicability,
  checkDefinition,
  checkJobPayloadSchema,
  type CheckCompleteRequest,
  type CheckId,
  type CheckJob,
  type CheckJobPayload,
  type CheckPlan,
  type CheckResultInfo,
  type CheckResultUpload,
  type CheckStatus,
  type ChecksRerunResponse,
  type OutputChecks,
} from '@artscii/shared/checks';
import { JOB_HEARTBEAT_MS } from '@artscii/shared/launcher';
import type { PromptChecks, PromptParams, Tier } from '@artscii/shared/prompts';
import type { Db } from '../db/database.ts';
import type { FinishResult, JobQueue, LeaseResult } from '../jobs/queue.ts';
import { resolveOutputPath } from '../outputs/storage.ts';
import type { OutputResolver } from '../render/resolver.ts';
import type { RenderSigner } from '../render/signing.ts';
import { countedRun, fakeRun } from '../runs/counted.ts';
import { runStaticChecks } from './static.ts';

/** Outputs handled per sweep, so a first start over a large backlog does not hold the write lock for long. */
const STATIC_SWEEP_LIMIT = 50;
const JOB_SWEEP_LIMIT = 200;
/** How often the server looks for outputs without current static results: "on upload", within this. */
export const STATIC_SWEEP_MS = 2000;

const JOB_ID_PATTERN = /^[A-Za-z0-9]{1,64}$/;

export interface CheckStoreOptions {
  db: Db;
  dataDir: string;
  queue: JobQueue;
  signer: RenderSigner;
  resolver: OutputResolver;
  /** Public base of the render listener, e.g. http://127.0.0.1:8788. */
  renderOrigin: string;
  /** The runtime plan without `skip`, which comes from each output's prompt version. */
  plan?: Omit<CheckPlan, 'skip'>;
  now?: () => Date;
  log?: { warn(obj: object, msg: string): void };
}

export type CompleteResult =
  { ok: true; results: CheckResultInfo[] } | { ok: false; status: 400 | 404 | 409; error: string };

export interface CheckStore {
  /** Runs the static checks for outputs whose current version has no result yet. Returns the output ids. */
  sweepStatic(): string[];
  /** Queues one check job for every counted output that has never had one, like the capture sweep. */
  enqueueMissing(): string[];
  claim(workerId: string): Promise<CheckJob | null>;
  heartbeat(jobId: string, workerId: string): LeaseResult;
  complete(jobId: string, request: CheckCompleteRequest): CompleteResult;
  fail(jobId: string, workerId: string, error: string, retry: boolean): FinishResult;
  /** Null when there is no such output. */
  list(outputId: string): OutputChecks | null;
  /** Runs the static checks again and queues a check job (unless one is open). Null without such an output. */
  rerun(outputId: string): ChecksRerunResponse | null;
  /** Re-runs every check whose newest result is older than its current version, or missing. */
  rerunStale(): ChecksRerunResponse;
  /** Starts the static sweep timer; `stop` ends it. */
  start(): void;
  stop(): void;
}

interface ResultRow {
  id: string;
  output_id: string;
  check_id: CheckId;
  checker_version: number;
  status: CheckStatus;
  value: number | null;
  measured_on: string | null;
  details_json: string;
  job_id: string | null;
  created_at: string;
}

function toInfo(row: ResultRow): CheckResultInfo {
  const current = checkDefinition(row.check_id)?.version ?? row.checker_version;
  return {
    id: row.id,
    outputId: row.output_id,
    checkId: row.check_id,
    checkerVersion: row.checker_version,
    status: row.status,
    value: row.value,
    measuredOn: row.measured_on,
    details: JSON.parse(row.details_json) as Record<string, unknown>,
    jobId: row.job_id,
    createdAt: row.created_at,
    stale: row.checker_version < current,
  };
}

interface OutputContext {
  id: string;
  path: string;
  bytes: number;
  params_json: string;
  checks_json: string;
  tier: Tier;
}

/**
 * The SQL condition "this output's newest result of some hard check failed", for the default leaderboard (plan
 * section 7: a failed hard check flags the output; it does not zero its score). `alias` is the `output` table's
 * alias in the calling query, a fixed identifier, never input.
 */
export function failedHardCheck(alias = 'o'): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) throw new Error(`not an SQL alias: ${alias}`);
  const ids = HARD_CHECK_IDS.map((id) => `'${id}'`).join(', ');
  return (
    `EXISTS (SELECT 1 FROM check_result fc WHERE fc.output_id = ${alias}.id AND fc.status = 'fail' ` +
    `AND fc.check_id IN (${ids}) AND NOT EXISTS (SELECT 1 FROM check_result nc ` +
    `WHERE nc.output_id = fc.output_id AND nc.check_id = fc.check_id ` +
    `AND (nc.created_at > fc.created_at OR (nc.created_at = fc.created_at AND nc.id > fc.id))))`
  );
}

/** Reads one output with its prompt version's limits and check list. Joins run only to reach the version. */
function outputContextQuery(db: Db) {
  return db.prepare<[string], OutputContext>(
    `SELECT o.id, o.path, o.bytes, v.params_json, v.checks_json, p.tier
     FROM output o
     JOIN run r ON r.id = o.run_id
     JOIN prompt_version v ON v.id = r.prompt_version_id
     JOIN prompt p ON p.id = v.prompt_id
     WHERE o.id = ?`,
  );
}

/** `NOT EXISTS` a result of the current version, for each of these checks, OR-ed: some check is due. */
function dueCondition(ids: readonly CheckId[]): string {
  return ids
    .map(
      (id) =>
        `NOT EXISTS (SELECT 1 FROM check_result c WHERE c.output_id = +o.id AND c.check_id = '${id}' ` +
        `AND c.checker_version >= ${checkDefinition(id)!.version})`,
    )
    .join(' OR ');
}

export function createCheckStore(options: CheckStoreOptions): CheckStore {
  const { db, dataDir, queue, signer, resolver, renderOrigin } = options;
  const basePlan = options.plan ?? DEFAULT_CHECK_PLAN;
  const now = options.now ?? (() => new Date());

  const context = outputContextQuery(db);
  const insert = db.prepare(
    `INSERT INTO check_result (id, output_id, check_id, checker_version, status, value, measured_on,
                               details_json, job_id, created_at)
     VALUES (@id, @outputId, @checkId, @checkerVersion, @status, @value, @measuredOn, @detailsJson, @jobId,
             @createdAt)`,
  );
  const resultsOf = db.prepare<[string], ResultRow>(
    `SELECT * FROM check_result WHERE output_id = ? ORDER BY created_at DESC, id DESC`,
  );
  const latestJob = db.prepare<[string], { id: string; status: string; error: string | null }>(
    `SELECT id, status, error FROM job
     WHERE kind = '${CHECK_JOB_KIND}' AND json_extract(payload_json, '$.outputId') = ?
     ORDER BY created_at DESC, id DESC LIMIT 1`,
  );
  const openJob = db.prepare<[string], { id: string }>(
    `SELECT id FROM job
     WHERE kind = '${CHECK_JOB_KIND}' AND json_extract(payload_json, '$.outputId') = ?
       AND status IN ('queued', 'claimed')
     LIMIT 1`,
  );
  const jobPayload = db.prepare<[string], { payload_json: string }>(
    `SELECT payload_json FROM job WHERE id = ? AND kind = '${CHECK_JOB_KIND}'`,
  );

  /**
   * Outputs whose index.html could not be read or made a static check throw; skipped until the next start (or a
   * re-run), so the log says it once and the sweep, which takes the oldest outputs first, is not stuck on them.
   */
  const unreadable = new Set<string>();

  function insertResults(
    outputId: string,
    results: readonly CheckResultUpload[],
    extra: { measuredOn: string | null; jobId: string | null },
  ): void {
    const at = now().toISOString();
    for (const r of results) {
      insert.run({
        id: ulid(),
        outputId,
        checkId: r.checkId,
        checkerVersion: r.checkerVersion,
        status: r.status,
        value: r.value,
        measuredOn: r.status === 'n/a' ? null : extra.measuredOn,
        detailsJson: JSON.stringify(r.details),
        jobId: extra.jobId,
        createdAt: at,
      });
    }
  }

  function naResult(id: CheckId, why: string): CheckResultUpload {
    return {
      checkId: id,
      checkerVersion: checkDefinition(id)!.version,
      status: 'n/a',
      value: null,
      details: { reason: why },
    };
  }

  function skipsFor(ctx: OutputContext): CheckId[] {
    const checks = JSON.parse(ctx.checks_json) as PromptChecks;
    return RUNTIME_CHECK_IDS.filter((id) => applicability(id, ctx.tier, checks) === 'n/a');
  }

  /** Runs and stores the static checks of one output. False when its file could not be read. */
  function runStatic(ctx: OutputContext): boolean {
    const file = resolveOutputPath(dataDir, ctx.path);
    let html: string;
    try {
      if (!file) throw new Error(`${ctx.path} is outside DATA_DIR/outputs`);
      html = readFileSync(file, 'utf8');
    } catch (err) {
      if (!unreadable.has(ctx.id)) {
        options.log?.warn(
          { outputId: ctx.id, err: String(err) },
          'static checks skipped: the output file could not be read',
        );
      }
      unreadable.add(ctx.id);
      return false;
    }
    const params = JSON.parse(ctx.params_json) as PromptParams;
    const checks = JSON.parse(ctx.checks_json) as PromptChecks;
    let results: CheckResultUpload[];
    try {
      results = runStaticChecks({ html, bytes: ctx.bytes, sizeLimitKb: params.size_limit_kb });
    } catch (err) {
      // The file is model output: a checker bug it trips must cost this output its static results, not stop
      // every output after it.
      options.log?.warn(
        { outputId: ctx.id, err: String(err) },
        'static checks failed on this output',
      );
      unreadable.add(ctx.id);
      return false;
    }
    results = results.map((r) =>
      applicability(r.checkId, ctx.tier, checks) === 'n/a'
        ? naResult(r.checkId, "the prompt version's checks mark it n/a")
        : r,
    );
    db.transaction(() => insertResults(ctx.id, results, { measuredOn: null, jobId: null }))();
    return true;
  }

  function enqueueFor(ctx: OutputContext): string {
    const payload: CheckJobPayload = {
      outputId: ctx.id,
      plan: { ...basePlan, skip: skipsFor(ctx) },
    };
    return queue.enqueue(CHECK_JOB_KIND, payload);
  }

  function payloadOf(jobId: string): CheckJobPayload | null {
    const row = jobPayload.get(jobId);
    if (!row) return null;
    const parsed = checkJobPayloadSchema.safeParse(JSON.parse(row.payload_json));
    return parsed.success ? parsed.data : null;
  }

  const isCheckJob = (jobId: string): boolean => queue.get(jobId)?.kind === CHECK_JOB_KIND;

  function sweepStatic(): string[] {
    // Flagged runs are left out (countedRun); fake runs are checked like they are captured (fakeRun), so the
    // path from launch to badges can be tried without spending limits. The + on o.id keeps the index in use.
    const due = db
      .prepare<[number], { id: string }>(
        `SELECT o.id FROM output o JOIN run r ON r.id = o.run_id
         WHERE (${countedRun('r')} OR ${fakeRun('r')})
           AND (${dueCondition(STATIC_CHECK_IDS)})
         ORDER BY o.created_at, o.id
         LIMIT ?`,
      )
      .all(STATIC_SWEEP_LIMIT + unreadable.size);
    const done: string[] = [];
    for (const { id } of due) {
      if (unreadable.has(id)) continue;
      const ctx = context.get(id);
      if (ctx && runStatic(ctx)) done.push(id);
      if (done.length >= STATIC_SWEEP_LIMIT) break;
    }
    return done;
  }

  const enqueueTx = db.transaction((): string[] => {
    const unchecked = db
      .prepare<[number], { id: string }>(
        `SELECT o.id FROM output o JOIN run r ON r.id = o.run_id
         WHERE (${countedRun('r')} OR ${fakeRun('r')})
           AND NOT EXISTS (SELECT 1 FROM job j
                           WHERE j.kind = '${CHECK_JOB_KIND}'
                             AND json_extract(j.payload_json, '$.outputId') = +o.id)
         ORDER BY o.created_at, o.id
         LIMIT ?`,
      )
      .all(JOB_SWEEP_LIMIT);
    const ids: string[] = [];
    for (const { id } of unchecked) {
      const ctx = context.get(id);
      if (ctx) ids.push(enqueueFor(ctx));
    }
    return ids;
  });
  const enqueueMissing = (): string[] => enqueueTx.immediate();

  let timer: NodeJS.Timeout | undefined;

  return {
    sweepStatic,
    enqueueMissing,

    async claim(workerId) {
      enqueueMissing();
      for (;;) {
        const claimed = queue.claim(workerId, { kinds: [CHECK_JOB_KIND] });
        if (!claimed) return null;
        const parsed = checkJobPayloadSchema.safeParse(claimed.payload);
        if (!parsed.success) {
          queue.fail(
            claimed.id,
            workerId,
            `The job's payload does not match this version of ArtSCII (${parsed.error.issues[0]?.message ?? 'invalid'}).`,
          );
          continue;
        }
        const { outputId, plan } = parsed.data;
        if (!(await resolver.resolve(outputId))) {
          queue.fail(
            claimed.id,
            workerId,
            `Output ${outputId} has no index.html under DATA_DIR any more, so there is nothing to check.`,
          );
          continue;
        }
        const { path: renderPath } = signer.sign(outputId);
        return {
          jobId: claimed.id,
          outputId,
          renderUrl: `${renderOrigin}${renderPath}`,
          leaseExpiresAt: claimed.leaseExpiresAt,
          attempts: claimed.attempts,
          heartbeatMs: JOB_HEARTBEAT_MS,
          plan,
        };
      }
    },

    heartbeat(jobId, workerId) {
      if (!isCheckJob(jobId)) return { ok: false, reason: `No check job ${jobId}.` };
      return queue.heartbeat(jobId, workerId);
    },

    complete(jobId, request) {
      if (!JOB_ID_PATTERN.test(jobId)) return { ok: false, status: 404, error: `No job ${jobId}.` };
      const info = queue.get(jobId);
      const payload = info && payloadOf(jobId);
      if (!info || !payload) return { ok: false, status: 404, error: `No check job ${jobId}.` };
      const at = now().toISOString();
      if (
        info.status !== 'claimed' ||
        info.claimedBy !== request.workerId ||
        info.leaseExpiresAt === null ||
        info.leaseExpiresAt <= at
      ) {
        return {
          ok: false,
          status: 409,
          error: `Job ${jobId} is not held by ${request.workerId} (it is ${info.status}); drop these results.`,
        };
      }

      const skip = new Set(payload.plan.skip);
      const expected = RUNTIME_CHECK_IDS.filter((id) => !skip.has(id));
      const seen = new Set<CheckId>();
      for (const r of request.results) {
        const def = checkDefinition(r.checkId);
        if (!def || def.place !== 'runtime' || skip.has(r.checkId)) {
          return { ok: false, status: 400, error: `${r.checkId} is not planned for this job.` };
        }
        if (seen.has(r.checkId)) {
          return { ok: false, status: 400, error: `${r.checkId} was sent twice.` };
        }
        seen.add(r.checkId);
        if (r.checkerVersion !== def.version) {
          return {
            ok: false,
            status: 400,
            error:
              `${r.checkId} came as version ${r.checkerVersion}, but this server knows version ${def.version}. ` +
              'Run the capture worker and the server from the same ArtSCII version.',
          };
        }
        if (r.status === 'n/a') {
          return {
            ok: false,
            status: 400,
            error: `${r.checkId} is planned, so it cannot be n/a; report a warn with the reason instead.`,
          };
        }
        if (r.status === 'fail' && !def.hard) {
          return { ok: false, status: 400, error: `${r.checkId} warns at most; it never fails.` };
        }
      }
      const missing = expected.filter((id) => !seen.has(id));
      if (missing.length > 0)
        return { ok: false, status: 400, error: `Missing ${missing.join(', ')}.` };

      const skipped = RUNTIME_CHECK_IDS.filter((id) => skip.has(id)).map((id) =>
        naResult(id, "the prompt version's checks or its tier mark it n/a"),
      );
      try {
        db.transaction(() => {
          insertResults(payload.outputId, request.results, {
            measuredOn: request.measuredOn,
            jobId,
          });
          insertResults(payload.outputId, skipped, { measuredOn: null, jobId });
          const done = queue.complete(jobId, request.workerId);
          if (!done.ok) throw new Error(done.reason);
        })();
      } catch (err) {
        if (err instanceof Error && !('code' in err)) {
          return { ok: false, status: 409, error: err.message };
        }
        throw err;
      }
      return {
        ok: true,
        results: resultsOf
          .all(payload.outputId)
          .filter((r) => r.job_id === jobId)
          .map(toInfo),
      };
    },

    fail(jobId, workerId, error, retry) {
      if (!isCheckJob(jobId)) return { ok: false, reason: `No check job ${jobId}.` };
      return retry ? queue.release(jobId, workerId, error) : queue.fail(jobId, workerId, error);
    },

    list(outputId) {
      if (!context.get(outputId)) return null;
      const history = resultsOf.all(outputId).map(toInfo);
      const current: CheckResultInfo[] = [];
      for (const def of CHECKS) {
        const newest = history.find((r) => r.checkId === def.id);
        if (newest) current.push(newest);
      }
      return {
        outputId,
        current,
        history,
        hardFailures: current
          .filter((r) => r.status === 'fail' && checkDefinition(r.checkId)?.hard)
          .map((r) => r.checkId),
        job: latestJob.get(outputId) ?? null,
      };
    },

    rerun(outputId) {
      const ctx = context.get(outputId);
      if (!ctx) return null;
      unreadable.delete(outputId);
      const wrote = runStatic(ctx);
      const open = openJob.get(outputId);
      return {
        staticResults: wrote ? STATIC_CHECK_IDS.length : 0,
        queuedJobs: open ? [] : [enqueueFor(ctx)],
      };
    },

    rerunStale() {
      let staticResults = 0;
      for (let swept = sweepStatic(); swept.length > 0; swept = sweepStatic()) {
        staticResults += swept.length * STATIC_CHECK_IDS.length;
      }
      const queued = db
        .transaction((): string[] => {
          const stale = db
            .prepare<[], { id: string }>(
              `SELECT o.id FROM output o JOIN run r ON r.id = o.run_id
             WHERE (${countedRun('r')} OR ${fakeRun('r')})
               AND (${dueCondition(RUNTIME_CHECK_IDS)})
               AND NOT EXISTS (SELECT 1 FROM job j
                               WHERE j.kind = '${CHECK_JOB_KIND}' AND j.status IN ('queued', 'claimed')
                                 AND json_extract(j.payload_json, '$.outputId') = +o.id)
             ORDER BY o.created_at, o.id`,
            )
            .all();
          const ids: string[] = [];
          for (const { id } of stale) {
            const ctx = context.get(id);
            if (ctx) ids.push(enqueueFor(ctx));
          }
          return ids;
        })
        .immediate();
      return { staticResults, queuedJobs: queued };
    },

    start() {
      if (timer) return;
      const tick = () => {
        try {
          sweepStatic();
        } catch (err) {
          options.log?.warn({ err: String(err) }, 'the static check sweep failed');
        }
      };
      tick();
      timer = setInterval(tick, STATIC_SWEEP_MS);
      timer.unref();
    },

    stop() {
      clearInterval(timer);
      timer = undefined;
    },
  };
}
