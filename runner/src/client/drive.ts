// Drives one claimed run job through a `RunLauncher`: find or start the
// thread, report it, poll until the turn ends while renewing the lease, collect, finish the job. The CLI adapter adds timeouts, approvals, archiving and storing the output on top; this is the part every adapter shares.
//
// It lives in the runner package, because the standalone runner drives jobs through the server's HTTP
// API (client/http.ts) while the server's own runners drive them through the job queue directly. Both fit
// `JobLease`; every lease call is awaited, so the HTTP one can take its round trip.
import {
  JOB_HEARTBEAT_MS,
  type CollectedOutput,
  type RunHandle,
  type RunJob,
  type RunLauncher,
} from '@artscii/shared/launcher';

/** Plan section 8.1: poll `t3 thread show` every 15 s. */
export const RUN_POLL_MS = 15 * 1000;

export type Awaitable<T> = T | Promise<T>;
export type LeaseResult = { ok: true; leaseExpiresAt: string } | { ok: false; reason: string };
export type FinishResult = { ok: true } | { ok: false; reason: string };

/**
 * The holder-only calls of the job queue (apps/server/src/jobs/queue.ts), which the server's `JobQueue` fits as
 * it is and the HTTP client fits over the network. Each refuses a runner that no longer holds the job.
 */
export interface JobLease {
  heartbeat(jobId: string, workerId: string): Awaitable<LeaseResult>;
  /** Stores the thread id and link before anything else happens (ADR 0001). */
  reportThread(
    jobId: string,
    workerId: string,
    thread: { threadId: string; threadLink: string | null },
  ): Awaitable<LeaseResult>;
  complete(jobId: string, workerId: string): Awaitable<FinishResult>;
  fail(jobId: string, workerId: string, error: string): Awaitable<FinishResult>;
  release(jobId: string, workerId: string, reason: string): Awaitable<FinishResult>;
}

export interface RunJobDeps {
  queue: JobLease;
  launcher: RunLauncher;
  workerId: string;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  pollMs?: number;
  heartbeatMs?: number;
}

export type ResolvedHandle =
  | { ok: true; handle: RunHandle; how: 'resumed' | 'found-by-title' | 'started' | 'sent' }
  | { ok: false; outcome: Exclude<RunJobOutcome, { kind: 'completed' }> };

/** `C` is what collecting a finished turn gives: an output for a run or follow-up, the reply for a judge run. */
export type RunJobOutcome<C = CollectedOutput> =
  | { kind: 'completed'; handle: RunHandle; collected: C }
  /** The job failed for good; `error` says what to check. */
  | { kind: 'failed'; error: string }
  /** Another runner holds the job now, or its lease ran out; this runner must stop touching it. */
  | { kind: 'lost-lease'; reason: string }
  /** The adapter threw (T3 not answering, say); the job went back to the queue or failed past its attempts. */
  | { kind: 'released'; reason: string };

/**
 * An adapter error that fails the same way on every claim (the CLI refused an argument, or printed output this
 * version cannot read), marked by `permanent: true` on the error. Retrying it would only spend two more claims
 * before giving up, and hide the real message behind "Gave up after 3 claims".
 */
export function isPermanentLaunchError(err: unknown): err is Error {
  return err instanceof Error && (err as { permanent?: unknown }).permanent === true;
}

/**
 * Find before start (AGENTS.md forbidden pattern, ADR 0001). A job that already holds a thread id resumes that
 * thread and never starts another, even if the thread cannot be found. A job without one looks for a thread with
 * the run's title first, which covers a runner that died after starting a thread but before reporting it. Only
 * when both come up empty does it start a thread, and the thread id is reported before anything else happens.
 */
export async function resolveRunHandle(deps: RunJobDeps, job: RunJob): Promise<ResolvedHandle> {
  const { queue, launcher, workerId } = deps;
  const found = await launcher.find(job);

  if (job.threadId !== null) {
    if (found) return { ok: true, handle: found, how: 'resumed' };
    const error =
      `Thread ${job.threadId} was reported for run ${job.runId} but is gone from T3. ArtSCII does not start a ` +
      'second thread for the same run; look for the thread in T3, then queue the run again.';
    const failed = await queue.fail(job.jobId, workerId, error);
    if (!failed.ok) return { ok: false, outcome: { kind: 'lost-lease', reason: failed.reason } };
    return { ok: false, outcome: { kind: 'failed', error } };
  }

  const handle = found ?? (await launcher.start(job));
  if (handle.threadId === null) {
    throw new Error(`The ${job.hostId} adapter returned no thread id for run ${job.runId}.`);
  }
  const reported = await queue.reportThread(job.jobId, workerId, {
    threadId: handle.threadId,
    threadLink: handle.threadLink,
  });
  if (!reported.ok) return { ok: false, outcome: { kind: 'lost-lease', reason: reported.reason } };
  return { ok: true, handle, how: found ? 'found-by-title' : 'started' };
}

/**
 * Runs a claimed job to its end. `deliver` receives the collected output (or collection failure) while the
 * lease is still held; the job completes after it returns.
 */
export async function processRunJob(
  deps: RunJobDeps,
  job: RunJob,
  deliver: (job: RunJob, handle: RunHandle, collected: CollectedOutput) => Promise<void> | void,
): Promise<RunJobOutcome> {
  return driveJob(deps, job, () => resolveRunHandle(deps, job), deliver);
}

/**
 * The part every job that waits on one turn shares (a run's first turn, a follow-up, a judge run): get the handle,
 * poll until the turn ends while renewing the lease, collect, deliver, finish the job. `resolve` decides how the
 * turn begins; a follow-up sends a message to the run's thread instead of finding or starting one. `collect`
 * replaces the launcher's output collection; a judge run collects the agent's reply instead of an HTML file.
 */
export async function driveJob<J extends { jobId: string }, C = CollectedOutput>(
  deps: RunJobDeps,
  job: J,
  resolve: () => Promise<ResolvedHandle>,
  deliver: (job: J, handle: RunHandle, collected: C) => Promise<void> | void,
  collect?: (handle: RunHandle) => Promise<C>,
): Promise<RunJobOutcome<C>> {
  const { queue, launcher, workerId, now, sleep } = deps;
  const pollMs = deps.pollMs ?? RUN_POLL_MS;
  const heartbeatMs = deps.heartbeatMs ?? JOB_HEARTBEAT_MS;

  try {
    const resolved = await resolve();
    if (!resolved.ok) return resolved.outcome;
    const { handle } = resolved;

    let lastBeat = now().getTime();
    const beatIfDue = async (force: boolean): Promise<RunJobOutcome<never> | null> => {
      if (!force && now().getTime() - lastBeat < heartbeatMs) return null;
      const beat = await queue.heartbeat(job.jobId, workerId);
      if (!beat.ok) return { kind: 'lost-lease', reason: beat.reason };
      lastBeat = now().getTime();
      return null;
    };

    for (;;) {
      const status = await launcher.status(handle);
      if (status.state === 'running') {
        await sleep(pollMs);
        const lost = await beatIfDue(false);
        if (lost) return lost;
        continue;
      }
      if (status.state !== 'done') {
        const error = `The turn ended as ${status.state}${status.error ? `: ${status.error}` : ''}.`;
        const failed = await queue.fail(job.jobId, workerId, error);
        return failed.ok
          ? { kind: 'failed', error }
          : { kind: 'lost-lease', reason: failed.reason };
      }
      const collected = collect
        ? await collect(handle)
        : ((await launcher.collect(handle, handle.turn)) as C);
      // Renew right before delivering, so a runner whose lease ran out while collecting does not deliver an
      // output that the runner holding the job now will deliver too.
      const lost = await beatIfDue(true);
      if (lost) return lost;
      await deliver(job, handle, collected);
      const done = await queue.complete(job.jobId, workerId);
      return done.ok
        ? { kind: 'completed', handle, collected }
        : { kind: 'lost-lease', reason: done.reason };
    }
  } catch (err) {
    if (isPermanentLaunchError(err)) {
      const error = `${err.message} Not retried: this fails the same way on every claim.`;
      const failed = await queue.fail(job.jobId, workerId, error);
      return failed.ok ? { kind: 'failed', error } : { kind: 'lost-lease', reason: failed.reason };
    }
    const reason = err instanceof Error ? err.message : String(err);
    const released = await queue.release(job.jobId, workerId, reason);
    return released.ok
      ? { kind: 'released', reason }
      : { kind: 'lost-lease', reason: released.reason };
  }
}
