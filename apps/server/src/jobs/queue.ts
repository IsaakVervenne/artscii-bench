// The job queue. A runner claims a job under a lease, renews it by heartbeat while the
// turn runs, and finishes it. A runner that dies stops renewing; once its lease runs out the job goes back to
// the queue, and the next claim counts another attempt. Past the maximum the job fails with what to check.
//
// Every holder-only call (heartbeat, report, finish) checks the holder and an unexpired lease in its own WHERE
// clause, so a runner whose lease ran out cannot write over the runner that claimed the job after it.
import { ulid } from 'ulid';
import {
  JOB_LEASE_MS,
  JOB_MAX_ATTEMPTS,
  runJobPayloadSchema,
  type JobInfo,
  type JobStatus,
  type RunJob,
  type RunJobPayload,
} from '@artscii/shared/launcher';
import type { OverridableState } from '@artscii/shared/limits';
import type { Db } from '../db/database.ts';

/**
 * What the admission says about one queued job. `overLimit` is the limit state only the job's "Start anyway" let it
 * past; null when it would have started without one.
 */
export type Admitted = { admit: true; overLimit: OverridableState | null } | { admit: false };

/**
 * Decides, inside the claim transaction, which queued jobs may start now (the limit gate,
 * limits/gate.ts). `begin` reads its state once per claim; the function it returns is asked for each queued job
 * in queue order until one is admitted. Without an admission every job may start.
 */
export interface JobAdmission {
  begin(): (kind: string, payload: unknown, job: { limitOverride: boolean }) => Admitted;
}

export interface JobQueueOptions {
  db: Db;
  admission?: JobAdmission;
  /** Injected so tests can move time; every lease time comes from here. */
  now?: () => Date;
  leaseMs?: number;
  maxAttempts?: number;
}

export interface ClaimedJob {
  id: string;
  kind: string;
  payload: unknown;
  attempts: number;
  leaseExpiresAt: string;
}

export type LeaseResult = { ok: true; leaseExpiresAt: string } | { ok: false; reason: string };
export type FinishResult = { ok: true } | { ok: false; reason: string };

export interface ExpiredSweep {
  requeued: string[];
  failed: string[];
}

export interface JobQueue {
  enqueue(kind: string, payload: unknown): string;
  /** Validates the payload; refuses a second open job for the same run. */
  enqueueRun(payload: RunJobPayload): string;
  /**
   * Takes the oldest queued job of these kinds (and host, when given) that the admission lets start, atomically,
   * under a fresh lease.
   */
  claim(
    workerId: string,
    filter?: { kinds?: readonly string[]; hostId?: string },
  ): ClaimedJob | null;
  /** `claim` for run jobs of one host, with the payload parsed. */
  claimRun(workerId: string, hostId: string): RunJob | null;
  heartbeat(jobId: string, workerId: string): LeaseResult;
  /** Stores the thread id and link in the payload and on the run, before anything else happens (ADR 0001). */
  reportThread(
    jobId: string,
    workerId: string,
    thread: { threadId: string; threadLink: string | null },
  ): LeaseResult;
  complete(jobId: string, workerId: string): FinishResult;
  /** Final: the job will not run again. */
  fail(jobId: string, workerId: string, error: string): FinishResult;
  /** Gives the job back for another runner (T3 stopped answering, say); fails it past the maximum. */
  release(jobId: string, workerId: string, reason: string): FinishResult;
  /**
   * Puts jobs whose lease ran out back in the queue, or fails them past the maximum. A failed run job also ends
   * its run as failed, with its thread recorded as archive pending. `claim` runs it first.
   */
  requeueExpired(): ExpiredSweep;
  get(jobId: string): JobInfo | undefined;
}

interface JobRow {
  id: string;
  kind: string;
  payload_json: string;
  status: string;
  claimed_by: string | null;
  lease_expires_at: string | null;
  attempts: number;
  error: string | null;
  created_at: string;
  updated_at: string;
}

/** A queued job as the claim reads it: with its open "Start anyway", if it has one. */
interface QueuedRow extends JobRow {
  override_id: string | null;
}

function toInfo(row: JobRow): JobInfo {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status as JobStatus,
    claimedBy: row.claimed_by,
    leaseExpiresAt: row.lease_expires_at,
    attempts: row.attempts,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function hostOf(row: JobRow): string | null {
  try {
    const host = (JSON.parse(row.payload_json) as { hostId?: unknown }).hostId;
    return typeof host === 'string' ? host : null;
  } catch {
    return null;
  }
}

function runIdOf(row: JobRow): string | null {
  try {
    const runId = (JSON.parse(row.payload_json) as { runId?: unknown }).runId;
    return typeof runId === 'string' ? runId : null;
  } catch {
    return null;
  }
}

/** The message a job fails with once it ran out of attempts: what happened last and what to check. */
export function gaveUpMessage(attempts: number, lastEnd: string, hostId: string | null): string {
  const where = hostId ? `the runner on host ${hostId}` : 'the runner';
  return (
    `Gave up after ${attempts} claims; the last one ended because ${lastEnd}. Check that ${where} is ` +
    'running and that T3 answers there (`t3 thread list`), then queue the run again.'
  );
}

export function createJobQueue(options: JobQueueOptions): JobQueue {
  const { db } = options;
  const now = options.now ?? (() => new Date());
  const leaseMs = options.leaseMs ?? JOB_LEASE_MS;
  const maxAttempts = options.maxAttempts ?? JOB_MAX_ATTEMPTS;

  const insert = db.prepare(
    `INSERT INTO job (id, kind, payload_json, status, attempts, created_at, updated_at)
     VALUES (@id, @kind, @payload, 'queued', 0, @at, @at)`,
  );
  const byId = db.prepare<[string], JobRow>('SELECT * FROM job WHERE id = ?');
  const expired = db.prepare<[string], JobRow>(
    `SELECT * FROM job WHERE status = 'claimed' AND lease_expires_at <= ? ORDER BY created_at, id`,
  );
  const requeue = db.prepare(
    `UPDATE job SET status = 'queued', claimed_by = NULL, lease_expires_at = NULL, error = @error,
                    updated_at = @at
     WHERE id = @id`,
  );
  const failRow = db.prepare(
    `UPDATE job SET status = 'failed', claimed_by = NULL, lease_expires_at = NULL, error = @error,
                    updated_at = @at
     WHERE id = @id`,
  );
  const queued = db.prepare<{ kinds: string | null; hostId: string | null }, QueuedRow>(
    `SELECT job.*,
            (SELECT o.id FROM job_limit_override o WHERE o.job_id = job.id AND o.used_at IS NULL) AS override_id
     FROM job
     WHERE status = 'queued'
       AND (@kinds IS NULL OR kind IN (SELECT value FROM json_each(@kinds)))
       AND (@hostId IS NULL OR json_extract(payload_json, '$.hostId') = @hostId)
     ORDER BY created_at, id`,
  );
  // first_claimed_at is set once: the UNKNOWN cap counts a turn job when it first started, not per re-claim.
  const take = db.prepare(
    `UPDATE job SET status = 'claimed', claimed_by = @workerId, lease_expires_at = @lease,
                    attempts = attempts + 1, first_claimed_at = coalesce(first_claimed_at, @at),
                    updated_at = @at
     WHERE id = @id AND status = 'queued'`,
  );
  // "Start anyway" is one-shot: the claim that takes the job consumes it, and records the state it passed.
  const useOverride = db.prepare(
    `UPDATE job_limit_override SET used_at = @at, passed_state = @passed WHERE id = @id AND used_at IS NULL`,
  );
  // The holder check every holder-only statement repeats: claimed, by this runner, lease not yet run out.
  const HELD = `id = @id AND status = 'claimed' AND claimed_by = @workerId AND lease_expires_at > @at`;
  const renew = db.prepare(
    `UPDATE job SET lease_expires_at = @lease, updated_at = @at WHERE ${HELD}`,
  );
  const setThread = db.prepare(
    `UPDATE job SET payload_json = json_set(payload_json, '$.threadId', @threadId, '$.threadLink', @threadLink),
                    updated_at = @at
     WHERE ${HELD} AND kind IN ('run', 'judge')`,
  );
  const setRunThread = db.prepare(
    `UPDATE run SET t3_thread_id = @threadId, t3_thread_link = @threadLink WHERE id = @runId`,
  );
  // A run job the sweep fails has no runner left to end its run: the runner whose lease ran out is gone. Only a
  // run that has not ended yet; a delivery may have stored it as done before the lease ran out. Archiving needs
  // the host's adapter, so the thread is only recorded as pending here.
  const endRun = db.prepare(
    `UPDATE run SET status = 'failed', error = @error,
                    t3_archive = CASE WHEN t3_thread_id IS NULL THEN t3_archive ELSE 'pending' END,
                    t3_archive_detail = CASE WHEN t3_thread_id IS NULL THEN t3_archive_detail
                                             ELSE 'not archived: the job ran out of claims with no runner holding it' END
     WHERE id = @runId AND status IN ('queued', 'running')`,
  );
  const finish = db.prepare(
    `UPDATE job SET status = @status, claimed_by = NULL, lease_expires_at = NULL, error = @error,
                    updated_at = @at
     WHERE ${HELD}`,
  );

  const iso = (ms: number): string => new Date(ms).toISOString();

  /** Why a holder-only call was refused, read back after the guarded UPDATE changed nothing. */
  function notHeld(jobId: string, workerId: string, at: string): string {
    const row = byId.get(jobId);
    if (!row) return `No job ${jobId}.`;
    if (row.status !== 'claimed') return `Job ${jobId} is ${row.status}, not claimed.`;
    if (row.claimed_by !== workerId) {
      return `Job ${jobId} is held by ${row.claimed_by ?? 'nobody'} now; stop working on it.`;
    }
    if (row.lease_expires_at !== null && row.lease_expires_at <= at) {
      return `The lease on job ${jobId} ran out at ${row.lease_expires_at}; stop working on it.`;
    }
    return `Job ${jobId} is not held by ${workerId}.`;
  }

  function endAttempt(row: JobRow, lastEnd: string, at: string): 'requeued' | 'failed' {
    if (row.attempts >= maxAttempts) {
      failRow.run({ id: row.id, error: gaveUpMessage(row.attempts, lastEnd, hostOf(row)), at });
      return 'failed';
    }
    requeue.run({
      id: row.id,
      error: `Queued again (claim ${row.attempts} of ${maxAttempts} ended because ${lastEnd}).`,
      at,
    });
    return 'requeued';
  }

  const sweep = (at: string): ExpiredSweep => {
    const result: ExpiredSweep = { requeued: [], failed: [] };
    for (const row of expired.all(at)) {
      const lastEnd = `the lease of ${row.claimed_by ?? 'its runner'} ran out at ${row.lease_expires_at}`;
      const ended = endAttempt(row, lastEnd, at);
      result[ended].push(row.id);
      // A judge run ends the same way: its run row would otherwise stay `running` with nobody left to end it.
      if (ended === 'failed' && (row.kind === 'run' || row.kind === 'judge')) {
        const runId = runIdOf(row);
        if (runId) endRun.run({ runId, error: byId.get(row.id)!.error });
      }
    }
    return result;
  };

  const claimTx = db.transaction(
    (workerId: string, kinds: readonly string[] | undefined, hostId: string | undefined) => {
      const nowMs = now().getTime();
      const at = iso(nowMs);
      sweep(at);
      const admit = options.admission?.begin() ?? null;
      let row: QueuedRow | undefined;
      let overLimit: OverridableState | null = null;
      // Oldest first; a job the gate holds back (its account at a limit) does not block the ones behind it. `all`,
      // not `iterate`: the gate may read the database while it decides, which an open iterator would refuse.
      for (const candidate of queued.all({
        kinds: kinds ? JSON.stringify(kinds) : null,
        hostId: hostId ?? null,
      })) {
        let payload: unknown;
        try {
          payload = JSON.parse(candidate.payload_json);
        } catch {
          payload = null;
        }
        const verdict =
          admit === null
            ? null
            : admit(candidate.kind, payload, { limitOverride: candidate.override_id !== null });
        if (verdict === null || verdict.admit) {
          row = candidate;
          overLimit = verdict?.overLimit ?? null;
          break;
        }
      }
      if (!row) return null;
      const lease = iso(nowMs + leaseMs);
      take.run({ id: row.id, workerId, lease, at });
      if (row.override_id !== null) useOverride.run({ id: row.override_id, at, passed: overLimit });
      const claimed: ClaimedJob = {
        id: row.id,
        kind: row.kind,
        payload: JSON.parse(row.payload_json) as unknown,
        attempts: row.attempts + 1,
        leaseExpiresAt: lease,
      };
      return claimed;
    },
  );

  const queue: JobQueue = {
    enqueue(kind, payload) {
      const id = ulid();
      insert.run({ id, kind, payload: JSON.stringify(payload), at: now().toISOString() });
      return id;
    },

    enqueueRun(payload) {
      const parsed = runJobPayloadSchema.parse(payload);
      try {
        return queue.enqueue('run', parsed);
      } catch (err) {
        if (err instanceof Error && 'code' in err && err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
          throw new Error(
            `Run ${parsed.runId} already has a queued or claimed job; wait for it to finish or fail.`,
            { cause: err },
          );
        }
        throw err;
      }
    },

    claim(workerId, filter = {}) {
      // IMMEDIATE takes the write lock before the SELECT, so a second connection cannot pick the same job
      // between our read and our update.
      return claimTx.immediate(workerId, filter.kinds, filter.hostId);
    },

    claimRun(workerId, hostId) {
      for (;;) {
        const claimed = queue.claim(workerId, { kinds: ['run'], hostId });
        if (!claimed) return null;
        const parsed = runJobPayloadSchema.safeParse(claimed.payload);
        if (parsed.success) return { jobId: claimed.id, ...parsed.data };
        // A payload written by an older version; running it could start a thread with the wrong settings.
        queue.fail(
          claimed.id,
          workerId,
          `The job's payload does not match this version of ArtSCII (${parsed.error.issues[0]?.message ?? 'invalid'}). Queue the run again.`,
        );
      }
    },

    heartbeat(jobId, workerId) {
      const nowMs = now().getTime();
      const at = iso(nowMs);
      const lease = iso(nowMs + leaseMs);
      const changed = renew.run({ id: jobId, workerId, lease, at }).changes;
      return changed === 1
        ? { ok: true, leaseExpiresAt: lease }
        : { ok: false, reason: notHeld(jobId, workerId, at) };
    },

    reportThread(jobId, workerId, thread) {
      const at = now().toISOString();
      return db.transaction((): LeaseResult => {
        const params = { id: jobId, workerId, at, ...thread };
        if (setThread.run(params).changes !== 1) {
          return { ok: false, reason: notHeld(jobId, workerId, at) };
        }
        const row = byId.get(jobId)!;
        const runId = (JSON.parse(row.payload_json) as { runId: string }).runId;
        setRunThread.run({ runId, ...thread });
        return { ok: true, leaseExpiresAt: row.lease_expires_at! };
      })();
    },

    complete(jobId, workerId) {
      const at = now().toISOString();
      const changed = finish.run({ id: jobId, workerId, at, status: 'done', error: null }).changes;
      return changed === 1 ? { ok: true } : { ok: false, reason: notHeld(jobId, workerId, at) };
    },

    fail(jobId, workerId, error) {
      const at = now().toISOString();
      const changed = finish.run({ id: jobId, workerId, at, status: 'failed', error }).changes;
      return changed === 1 ? { ok: true } : { ok: false, reason: notHeld(jobId, workerId, at) };
    },

    release(jobId, workerId, reason) {
      const at = now().toISOString();
      return db
        .transaction((): FinishResult => {
          const row = byId.get(jobId);
          if (
            !row ||
            row.status !== 'claimed' ||
            row.claimed_by !== workerId ||
            row.lease_expires_at === null ||
            row.lease_expires_at <= at
          ) {
            return { ok: false, reason: notHeld(jobId, workerId, at) };
          }
          endAttempt(row, `${workerId} gave it back: ${reason}`, at);
          return { ok: true };
        })
        .immediate();
    },

    requeueExpired() {
      return db.transaction(() => sweep(now().toISOString())).immediate();
    },

    get(jobId) {
      const row = byId.get(jobId);
      return row ? toInfo(row) : undefined;
    },
  };
  return queue;
}
