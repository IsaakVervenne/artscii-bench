// The server's side of a T3 host's runner (ADR 0013): one `RunnerServer` per host, writing to the database
// directly. The in-process runner (launcher/t3cli.ts) uses it as it is; the runner routes (./routes.ts) call the
// same methods for a standalone runner, with the host taken from its token. So a run is claimed, stored and
// archived by the same code whichever way its runner reaches the server.
//
// Every job a method touches must be a `run` or `followup` job of this host; another host's job, or one that
// does not exist, is the same `RunnerApiError(404)`, so a stolen token learns nothing about other hosts.
import { followUpJobPayloadSchema, type FollowUpJob } from '@artscii/shared/followups';
import { JUDGE_JOB_KIND, type JudgeJob, type SignedJudgeInput } from '@artscii/shared/judges';
import {
  runJobPayloadSchema,
  type AccountLimit,
  type CollectedOutput,
  type HostHealth,
  type RunHandle,
  type RunJob,
  type TargetCapability,
} from '@artscii/shared/launcher';
import {
  LATE_NOT_THIS_HOSTS_RUN,
  type PendingArchive,
  type RunnerWork,
} from '@artscii/shared/runner';
import type { RunnerServer, TurnFailureStatus } from '@artscii/runner/client/server';
import type { TurnMetricsReport } from '@artscii/runner/t3cli/adapter';
import type { Db } from '../db/database.ts';
import { answerOf, claimFollowUp } from '../followups/worker.ts';
import { createFollowUpStore } from '../followups/store.ts';
import type { JobQueue } from '../jobs/queue.ts';
import { createJudgeInputSigner, parseInputUrl } from '../judges/inputs.ts';
import { JudgeError, createJudgeStore } from '../judges/store.ts';
import { recordLimits } from '../limits/store.ts';
import { recordTurnMetrics } from '../metrics/store.ts';
import { createT3Delivery, recordHostHealth, seedTargets } from './store.ts';

export const NOT_THIS_HOSTS_JOB = 'No job with this id for this runner host.';
export const NOT_THIS_HOSTS_RUN = 'No archive-pending run with this id for this runner host.';
/** How often a waiting claim looks at the queue again. */
export const CLAIM_RETRY_MS = 1000;

/** A refusal the runner routes answer with `status`; the message says what to do. */
export class RunnerApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'RunnerApiError';
    this.status = status;
  }
}

export interface RunnerServiceOptions {
  db: Db;
  queue: JobQueue;
  dataDir: string;
  maxOutputBytes: number;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Told about every health report and capabilities report, for the launch dialog (./remote-hosts.ts). */
  onHealth?: (hostId: string, health: HostHealth) => void;
  onCapabilities?: (hostId: string, capabilities: TargetCapability[]) => void;
  /** Told about every call a runner makes for a job, so a host stays online while a long turn runs. */
  onContact?: (hostId: string) => void;
  /**
   * Signs and checks the URLs of judge inputs (ADR 0019); derived from the render URL key in the server, so
   * the in-process runner and the runner routes accept each other's URLs. A random key when left out (tests).
   */
  judgeInputKey?: Buffer;
}

interface JobRow {
  id: string;
  kind: string;
  payload_json: string;
  status: string;
  claimed_by: string | null;
  lease_expires_at: string | null;
  error: string | null;
}

// Maintenance, not counting: the retry pass archives the T3 threads of flagged runs too, because a flagged run's
// thread clutters the T3 sidebar just the same and nothing else ever comes back to it (the run board's pending
// list hides flagged runs). It counts, ranks and queues no run, so it has no countedRun(); counted-guard.test.ts
// lists it.
/** No job of the run is open: an open follow-up owns the thread and archives it itself when its turn ends. */
const NO_OPEN_JOB = `NOT EXISTS (SELECT 1 FROM job o WHERE o.status IN ('queued', 'claimed')
                                AND o.kind IN ('run', 'followup', 'judge')
                                AND json_extract(o.payload_json, '$.runId') = r.id)`;
/** The run's first turn (a judge run's only turn) ran on this host: only that host's T3 knows the thread id. */
const RUN_OF_HOST = `EXISTS (SELECT 1 FROM job j WHERE j.kind IN ('run', 'judge')
                       AND json_extract(j.payload_json, '$.runId') = r.id
                       AND json_extract(j.payload_json, '$.hostId') = @hostId)`;

function archiveRetryQueries(db: Db) {
  return {
    pending: db.prepare<{ hostId: string }, { id: string; t3_thread_id: string }>(
      `SELECT r.id, r.t3_thread_id FROM run r
       WHERE r.t3_archive = 'pending'
         AND r.t3_thread_id IS NOT NULL
         AND r.status IN ('done', 'failed', 'abandoned', 'needs-approval')
         AND ${RUN_OF_HOST}
         AND ${NO_OPEN_JOB}
       ORDER BY r.created_at, r.id`,
    ),
    // Only a run still pending with no open job: a follow-up claimed since, or the user's "archived by hand" on the
    // board, wins over what the pass found.
    settle: db.prepare(
      `UPDATE run AS r SET t3_archive = @archive, t3_archive_detail = @detail
       WHERE r.id = @runId AND r.t3_archive = 'pending' AND ${RUN_OF_HOST} AND ${NO_OPEN_JOB}`,
    ),
  };
}

/** The archive half of the service, for the retry pass's own tests (launcher/archive-retry.ts). */
export function archiveServer(
  db: Db,
  hostId: string,
): Pick<RunnerServer, 'archivePending' | 'settleArchive'> {
  const q = archiveRetryQueries(db);
  return {
    archivePending: (): PendingArchive[] =>
      q.pending.all({ hostId }).map((r) => ({ runId: r.id, threadId: r.t3_thread_id })),
    // A run of another host changes nothing, the same as one that is no longer pending.
    settleArchive(runId, state, detail) {
      q.settle.run({ runId, archive: state, detail, hostId });
    },
  };
}

/** The job kinds a T3 host's runner works on: a run's first turn, a follow-up, a judge run's turn. */
export const RUNNER_JOB_KINDS = ['run', 'followup', JUDGE_JOB_KIND] as const;
const RUNNER_KINDS = `(${RUNNER_JOB_KINDS.map((k) => `'${k}'`).join(', ')})`;

export type HostRunnerServer = RunnerServer & {
  readonly hostId: string;
  /** `claim` that stops waiting once `aborted()` says the runner hung up. */
  claimWaiting(
    workerId: string,
    waitMs: number,
    aborted: () => boolean,
  ): Promise<RunnerWork | null>;
  /**
   * Only the judge part of `claim`: the oldest judge job of this host the limit gate admits, with fresh signed input
   * URLs. For the fake runner (batches/fake-runner.ts), which claims run and follow-up jobs itself.
   */
  claimJudge(workerId: string): JudgeJob | null;
  /** Whether a job is a run, follow-up or judge job of this host. */
  owns(jobId: string): boolean;
  /** One judge input through its signed URL's parts; the routes' own way in (ADR 0019). */
  judgeInput(
    jobId: string,
    name: string,
    exp: unknown,
    sig: unknown,
  ):
    { ok: true; bytes: Buffer; contentType: string } | { ok: false; status: number; error: string };
};

export function createRunnerService(options: RunnerServiceOptions) {
  const { db, queue, maxOutputBytes } = options;
  const now = options.now ?? (() => new Date());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const delivery = createT3Delivery(options);
  const followUps = createFollowUpStore({ db, dataDir: options.dataDir, now });
  const capabilitiesSeen = new Set<string>();

  const judges = createJudgeStore({
    db,
    dataDir: options.dataDir,
    queue,
    signer: createJudgeInputSigner(options.judgeInputKey),
    now,
  });

  const jobById = db.prepare<[string], JobRow>(
    `SELECT id, kind, payload_json, status, claimed_by, lease_expires_at, error FROM job
     WHERE id = ? AND kind IN ${RUNNER_KINDS}`,
  );
  // A job this worker still holds: its claim answer got lost on the way (a dropped connection), or it asks
  // again after a restart that kept its worker id. Handing it back costs no attempt.
  // The run of a late delivery must be a run job's run on this host; a judge run's turn is not collected late.
  const runOfHost = db.prepare<[string, string], { one: 1 }>(
    `SELECT 1 AS one FROM job WHERE kind = 'run' AND json_extract(payload_json, '$.runId') = ?
       AND json_extract(payload_json, '$.hostId') = ? LIMIT 1`,
  );
  const heldBy = db.prepare<{ workerId: string; hostId: string; at: string }, JobRow>(
    `SELECT id, kind, payload_json, status, claimed_by, lease_expires_at, error FROM job
     WHERE status = 'claimed' AND claimed_by = @workerId AND lease_expires_at > @at
       AND kind IN ${RUNNER_KINDS} AND json_extract(payload_json, '$.hostId') = @hostId
     ORDER BY created_at, id LIMIT 1`,
  );

  function forHost(hostId: string): HostRunnerServer {
    const archive = archiveServer(db, hostId);

    function own(jobId: string): JobRow {
      const row = jobById.get(jobId);
      let host: unknown;
      try {
        host = row ? (JSON.parse(row.payload_json) as { hostId?: unknown }).hostId : null;
      } catch {
        host = null;
      }
      if (!row || host !== hostId) throw new RunnerApiError(404, NOT_THIS_HOSTS_JOB);
      options.onContact?.(hostId);
      return row;
    }

    function runJob(jobId: string): RunJob {
      const row = own(jobId);
      const parsed =
        row.kind === 'run' ? runJobPayloadSchema.safeParse(JSON.parse(row.payload_json)) : null;
      if (!parsed?.success) throw new RunnerApiError(409, `Job ${jobId} is not a run job.`);
      return { jobId, ...parsed.data };
    }

    function followUpJob(jobId: string): FollowUpJob {
      const row = own(jobId);
      const parsed =
        row.kind === 'followup'
          ? followUpJobPayloadSchema.safeParse(JSON.parse(row.payload_json))
          : null;
      if (!parsed?.success) throw new RunnerApiError(409, `Job ${jobId} is not a follow-up job.`);
      return { jobId, ...parsed.data };
    }

    /** The handle must name the job's own run on this host; the runner's word for it is not enough. */
    function checkHandle(handle: RunHandle | null, runId: string): void {
      if (handle && (handle.hostId !== hostId || handle.runId !== runId)) {
        throw new RunnerApiError(
          400,
          `The handle names another run or host than job's run ${runId}.`,
        );
      }
    }

    /** Output only while the runner holds the job, so a runner whose lease ran out cannot store over the next. */
    function checkHolder(jobId: string, workerId: string): void {
      const row = jobById.get(jobId)!;
      if (row.status !== 'claimed' || row.claimed_by !== workerId) {
        throw new RunnerApiError(
          409,
          `Job ${jobId} is ${row.status === 'claimed' ? 'held by another runner' : row.status} now; stop working on it.`,
        );
      }
    }

    /** A judge job of this host; another kind is a 409, as a run job asked for a follow-up's action is. */
    function judgeJob(jobId: string): void {
      const row = own(jobId);
      if (row.kind !== JUDGE_JOB_KIND)
        throw new RunnerApiError(409, `Job ${jobId} is not a judge job.`);
    }

    /** The run id of a run, follow-up or judge job; every kind's payload names it. */
    function runIdOf(row: JobRow): string {
      return (JSON.parse(row.payload_json) as { runId: string }).runId;
    }

    function judgeCall<T>(call: () => T): T {
      try {
        return call();
      } catch (err) {
        if (err instanceof JudgeError) throw new RunnerApiError(err.status, err.message);
        throw err;
      }
    }

    function toWork(row: JobRow): RunnerWork | null {
      if (row.kind === JUDGE_JOB_KIND) {
        const job = judges.heldJob(row.id);
        return job ? { kind: 'judge', job } : null;
      }
      if (row.kind === 'run') {
        const parsed = runJobPayloadSchema.safeParse(JSON.parse(row.payload_json));
        if (!parsed.success) return null;
        delivery.markRunning(parsed.data.runId);
        return { kind: 'run', job: { jobId: row.id, ...parsed.data } };
      }
      const parsed = followUpJobPayloadSchema.safeParse(JSON.parse(row.payload_json));
      if (!parsed.success) return null;
      return {
        kind: 'followup',
        job: { jobId: row.id, ...parsed.data },
        parent: followUps.parentFile(parsed.data.parentOutputId),
      };
    }

    function claimOnce(workerId: string): RunnerWork | null {
      const held = heldBy.get({ workerId, hostId, at: now().toISOString() });
      if (held) {
        const work = toWork(held);
        if (work && queue.heartbeat(held.id, workerId).ok) return work;
      }
      const job = queue.claimRun(workerId, hostId);
      if (job) {
        delivery.markRunning(job.runId);
        return { kind: 'run', job };
      }
      const followUp = claimFollowUp(queue, workerId, hostId);
      if (followUp) {
        return {
          kind: 'followup',
          job: followUp,
          parent: followUps.parentFile(followUp.parentOutputId),
        };
      }
      const judge = judges.claim(workerId, hostId);
      return judge ? { kind: 'judge', job: judge } : null;
    }

    async function claimWaiting(
      workerId: string,
      waitMs: number,
      aborted: () => boolean,
    ): Promise<RunnerWork | null> {
      const until = now().getTime() + waitMs;
      for (;;) {
        // A runner that hung up must not be handed a job it will never see: that would cost an attempt.
        if (aborted()) return null;
        const work = claimOnce(workerId);
        if (work || now().getTime() >= until) return work;
        await sleep(Math.min(CLAIM_RETRY_MS, until - now().getTime()));
      }
    }

    const server: HostRunnerServer = {
      hostId,
      claimJudge: (workerId) => judges.claim(workerId, hostId),
      owns(jobId) {
        try {
          own(jobId);
          return true;
        } catch {
          return false;
        }
      },

      reportHealth(health) {
        const mine = { ...health, hostId };
        recordHostHealth(db, mine);
        options.onHealth?.(hostId, mine);
        return { hostId, wantCapabilities: !capabilitiesSeen.has(hostId) };
      },

      reportCapabilities(capabilities) {
        const mine = capabilities.map((c) => ({ ...c, hostId }));
        const seeded = seedTargets(db, hostId, mine, now);
        capabilitiesSeen.add(hostId);
        options.onCapabilities?.(hostId, mine);
        return seeded;
      },

      reportLimits(limits: AccountLimit[]) {
        recordLimits(
          db,
          hostId,
          limits.map((l) => ({ ...l, hostId })),
          now(),
        );
      },

      claim: (workerId, waitMs) => claimWaiting(workerId, waitMs, () => false),
      claimWaiting,

      heartbeat(jobId, workerId) {
        own(jobId);
        return queue.heartbeat(jobId, workerId);
      },
      reportThread(jobId, workerId, thread) {
        const row = own(jobId);
        if (row.kind !== JUDGE_JOB_KIND) runJob(jobId);
        return queue.reportThread(jobId, workerId, thread);
      },
      complete(jobId, workerId) {
        own(jobId);
        return queue.complete(jobId, workerId);
      },
      fail(jobId, workerId, error) {
        own(jobId);
        return queue.fail(jobId, workerId, error);
      },
      release(jobId, workerId, reason) {
        own(jobId);
        return queue.release(jobId, workerId, reason);
      },
      jobState(jobId) {
        const row = own(jobId);
        const fresh = jobById.get(row.id)!;
        return { status: fresh.status, error: fresh.error };
      },

      deliverRun(jobId, workerId, handle: RunHandle, collected: CollectedOutput) {
        const job = runJob(jobId);
        checkHandle(handle, job.runId);
        checkHolder(jobId, workerId);
        return delivery.deliver(job, handle, collected);
      },

      recordRunFailure(jobId, handle, status: TurnFailureStatus, error) {
        const job = runJob(jobId);
        checkHandle(handle, job.runId);
        delivery.recordFailure(job, handle, status, error);
      },

      deliverFollowUp(jobId, workerId, handle, collected) {
        const job = followUpJob(jobId);
        checkHandle(handle, job.runId);
        checkHolder(jobId, workerId);
        followUps.storeTurn({
          runId: job.runId,
          ordinal: job.ordinal,
          parentOutputId: job.parentOutputId,
          parentRound: job.parentRound,
          text: job.text,
          message: job.message,
          footerVersion: job.footerVersion,
          t3RunId: handle.turn.t3RunId,
          requestedAt: handle.turn.requestedAt,
          reportedModel: collected.ok ? collected.reportedModel : null,
          answer: answerOf(collected, maxOutputBytes),
        });
      },

      recordFollowUpFailure(jobId, handle, status, error) {
        const job = followUpJob(jobId);
        checkHandle(handle, job.runId);
        if (handle.turn.ordinal !== job.ordinal || followUps.hasTurn(job.runId, job.ordinal)) {
          return { stored: false };
        }
        followUps.storeTurn({
          runId: job.runId,
          ordinal: job.ordinal,
          parentOutputId: job.parentOutputId,
          parentRound: job.parentRound,
          text: job.text,
          message: job.message,
          footerVersion: job.footerVersion,
          t3RunId: handle.turn.t3RunId,
          requestedAt: handle.turn.requestedAt,
          reportedModel: null,
          answer: { ok: false, status, error },
        });
        return { stored: true };
      },

      recordMetrics(jobId, report: TurnMetricsReport) {
        const row = own(jobId);
        // The turn is the job's own: a run or judge job's first turn, or the turn a follow-up was given when queued.
        const ordinal = row.kind === 'followup' ? followUpJob(jobId).ordinal : 0;
        const runId = runIdOf(row);
        return recordTurnMetrics(db, runId, ordinal, report);
      },

      setArchive(jobId, state, detail) {
        delivery.setArchive(runIdOf(own(jobId)), state, detail);
      },

      judgeInput(jobId, name, exp, sig) {
        judgeJob(jobId);
        return judgeCall(() => judges.readInput(jobId, name, exp, sig));
      },

      fetchJudgeInput(jobId, input: SignedJudgeInput) {
        // The in-process runner checks the same signed URL the standalone one would fetch.
        const url = parseInputUrl(input.url);
        if (!url || url.jobId !== jobId || url.name !== input.name) {
          throw new RunnerApiError(
            403,
            `The URL of input ${input.name} is not one of job ${jobId}'s.`,
          );
        }
        const read = server.judgeInput(jobId, input.name, url.exp, url.sig);
        if (!read.ok) throw new RunnerApiError(read.status, read.error);
        return read.bytes;
      },

      deliverJudge(jobId, workerId, handle, reply, reportedModel) {
        judgeJob(jobId);
        const payload = judgeCall(() => judges.payloadOf(jobId));
        checkHandle(handle, payload.runId);
        checkHolder(jobId, workerId);
        return judgeCall(() => judges.deliver(jobId, handle, reply, reportedModel));
      },

      recordJudgeFailure(jobId, handle, status, error) {
        judgeJob(jobId);
        const payload = judgeCall(() => judges.payloadOf(jobId));
        checkHandle(handle, payload.runId);
        judgeCall(() => judges.recordFailure(jobId, handle, status, error));
      },

      archivePending: () => archive.archivePending(),
      settleArchive: (runId, state, detail) => archive.settleArchive(runId, state, detail),

      deliverLate(handle, collected, metrics) {
        // Another host's run reads the same as one that does not exist, as for jobs.
        if (handle.hostId !== hostId || !runOfHost.get(handle.runId, hostId)) {
          return { refused: LATE_NOT_THIS_HOSTS_RUN };
        }
        options.onContact?.(hostId);
        const stored = delivery.deliverLate(handle, collected);
        if ('stored' in stored && stored.stored === 'delivered' && metrics) {
          // Separate from the delivery, as for every turn: a metric never costs the run its output.
          try {
            recordTurnMetrics(db, handle.runId, 0, metrics);
          } catch {
            // The output is stored; the turn keeps the times the delivery wrote.
          }
        }
        return stored;
      },
    };
    return server;
  }

  return { forHost };
}

export type RunnerService = ReturnType<typeof createRunnerService>;
