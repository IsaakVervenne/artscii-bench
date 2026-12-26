// The runner's loop for one T3 host, the same in both modes (ADR 0013). Two kinds of loop run
// side by side:
//
// - one host loop: check T3, report the host's health and capabilities, retry pending archives, look at the threads
//   of abandoned turns for a late answer, every RUNNER_IDLE_MS. These are the host's chores, so they run once
//   per host however many turns are in flight;
// - N claim slots: each claims a run job (else a follow-up, else a judge job), drives it through driveJob, hands
//   the result to the server, archives the thread and claims again. A turn holds its slot for up to its timeout,
//   so with one slot a slow turn on one account kept every other admitted job of the host queued.
//
// The slot count only bounds how many turns this process drives at once; the limit gate's max_parallel per account
// (apps/server/src/limits/gate.ts, decided inside the claim transaction) stays the cap that matters. The limit
// readings go out on a timer of their own, because the gate needs fresh readings while turns run.
//
// `server` is the server's runner service itself when this runs inside the server (`npm run dev` with
// ARTSCII_T3_RUNNER=1), or the HTTP client when it runs as the standalone runner (runner/src/main.ts).
import type { RunHandle } from '@artscii/shared/launcher';
import type { FollowUpParent, RunnerWork } from '@artscii/shared/runner';
import type { FollowUpJob } from '@artscii/shared/followups';
import { judgeRunJob, type JudgeJob, type JudgeVerdict } from '@artscii/shared/judges';
import { stageJudgeInputs } from '../judge-staging/stage.ts';
import { createLimitReporter } from '../limits.ts';
import type { T3CliAdapter } from '../t3cli/adapter.ts';
import { DEFAULT_RUNNER_SLOTS, MAX_RUNNER_SLOTS } from '../t3cli/config.ts';
import { FollowUpRefusedError, sendFollowUp } from '../t3cli/followup.ts';
import { createArchiveRetryPass } from './archive-retry.ts';
import { createLateWatch } from './late-watch.ts';
import {
  driveJob,
  processRunJob,
  resolveRunHandle,
  type RunJobDeps,
  type RunJobOutcome,
} from './drive.ts';
import type { RunnerServer } from './server.ts';

/** How often the loop looks for work when the queue is empty; also the health-check interval. */
export const RUNNER_IDLE_MS = 30_000;
/** Capabilities come from cache files that T3 rewrites every few minutes. */
export const CAPABILITIES_EVERY_MS = 10 * 60 * 1000;
/** After an empty long-poll: a short pause, so a server that ignores `waitMs` cannot make the loop spin. */
export const AFTER_EMPTY_POLL_MS = 1000;
export { DEFAULT_RUNNER_SLOTS, MAX_RUNNER_SLOTS };

/**
 * The worker id one slot claims and holds jobs under. One per slot, never shared: the server hands a claim back the
 * job its worker already holds (a lost claim answer), and every holder check compares this id, so two slots under
 * one id would drive the same job. `:` because the runner API's worker ids take only letters, digits and `._:-`.
 */
export function slotWorkerId(workerId: string, slot: number): string {
  return `${workerId}:slot${slot}`;
}

export interface Log {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface RunnerLoopOptions {
  server: RunnerServer;
  adapter: T3CliAdapter;
  workerId: string;
  log: Log;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  heartbeatMs?: number;
  /** How long one claim waits on the server for a job: 0 inside the server, RUNNER_CLAIM_WAIT_MS standalone. */
  claimWaitMs?: number;
  /** How often the host's limit readings are stored for the gate. Default every minute. */
  limitsEveryMs?: number;
  /** How often the runner retries archiving its host's "archive pending" threads. Default 10 minutes. */
  archiveRetryEveryMs?: number;
  /** How often the late watch looks at abandoned turns' threads, and for how long. Default 1 min and 2 h. */
  lateWatchEveryMs?: number;
  lateGraceMs?: number;
  /** How many turns this runner drives at once, 1 to MAX_RUNNER_SLOTS. Default DEFAULT_RUNNER_SLOTS. */
  slots?: number;
  /**
   * How long an idle slot and the host loop wait before they look again, in real time. RUNNER_IDLE_MS unless a test
   * shortens it.
   */
  idleMs?: number;
  /**
   * An error the next tick cannot fix, such as a revoked runner token: the loop stops and hands it to `onFatal`
   * instead of logging it every 30 s. Unset inside the server, where every error is worth another try.
   */
  isFatal?: (err: unknown) => boolean;
  onFatal?: (err: unknown) => void;
}

export type TickResult =
  | { kind: 'unhealthy'; problem: string | null }
  | { kind: 'idle' }
  | { kind: 'job'; runId: string; outcome: RunJobOutcome }
  /** A follow-up on a run's thread, claimed when no first turn was waiting. */
  | { kind: 'followup'; runId: string; outcome: RunJobOutcome }
  /** A judge run's one turn; `verdict` is what the server made of the reply, when one was delivered. */
  | {
      kind: 'judge';
      runId: string;
      outcome: RunJobOutcome<JudgeReply>;
      verdict: JudgeVerdict | null;
    };

/** What a judge turn collects: the agent's last message, which the server parses. */
export interface JudgeReply {
  reply: string;
  reportedModel: string | null;
}

/** A host check's result, which every slot reads before it claims. */
export interface HostCheck {
  healthy: boolean;
  problem: string | null;
}

export function createRunnerLoop(options: RunnerLoopOptions) {
  const { server, adapter, log, workerId } = options;
  const now = options.now ?? (() => new Date());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const claimWaitMs = options.claimWaitMs ?? 0;
  const idleMs = options.idleMs ?? RUNNER_IDLE_MS;
  const slots = options.slots ?? DEFAULT_RUNNER_SLOTS;
  if (!Number.isInteger(slots) || slots < 1 || slots > MAX_RUNNER_SLOTS) {
    throw new Error(`The runner takes 1 to ${MAX_RUNNER_SLOTS} claim slots, not ${slots}.`);
  }
  /** The drive dependencies of one slot: its own worker id for every lease call. */
  const depsFor = (slotId: string): RunJobDeps => ({
    queue: server,
    launcher: adapter,
    workerId: slotId,
    now,
    sleep,
    ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
    ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
  });
  /**
   * Run id → the work on that run in this process, chained. The server never hands out two open jobs of one run
   * (job_open_run, job_open_followup), but a slot still archives a run's thread after its job completed, and a
   * follow-up queued in that moment could otherwise be claimed by another slot, which unarchives and sends while the
   * first archives. The archive retry pass holds a run here too, and skips one that is busy. A job claimed again
   * after its lease ran out under a stuck slot also waits here instead of driving the thread twice. The wait renews
   * no lease (what it waits for is an archive call or a slot about to find its lease gone), so a job that waited
   * renews it once before it touches T3 (claimAndDrive).
   */
  const runWork = new Map<string, Promise<void>>();
  async function exclusive<T>(runId: string, work: () => Promise<T>): Promise<T> {
    const before = runWork.get(runId) ?? Promise.resolve();
    let done!: () => void;
    const finished = new Promise<void>((resolve) => (done = resolve));
    const mine = before.then(() => finished);
    runWork.set(runId, mine);
    await before;
    try {
      return await work();
    } finally {
      done();
      if (runWork.get(runId) === mine) runWork.delete(runId);
    }
  }

  /** For the host loop's passes: holds a run no slot works on, so a slot that claims a job of it waits. */
  const hold = (runId: string): (() => void) | null => {
    if (runWork.has(runId)) return null;
    let done!: () => void;
    const held = new Promise<void>((resolve) => (done = resolve));
    runWork.set(runId, held);
    return () => {
      done();
      if (runWork.get(runId) === held) runWork.delete(runId);
    };
  };
  const archiveRetry = createArchiveRetryPass({
    server,
    adapter,
    log,
    now,
    hold,
    ...(options.archiveRetryEveryMs === undefined ? {} : { everyMs: options.archiveRetryEveryMs }),
  });
  const lateWatch = createLateWatch({
    server,
    adapter,
    log,
    now,
    hold,
    ...(options.lateWatchEveryMs === undefined ? {} : { everyMs: options.lateWatchEveryMs }),
    ...(options.lateGraceMs === undefined ? {} : { graceMs: options.lateGraceMs }),
  });
  let capabilitiesAt: number | null = null;
  let stopped = false;
  /** Bumped by every start(), so loops of an earlier start that wake after a stop() and start() end. */
  let generation = 0;
  /** The last host check, and the slots waiting for the next one while T3 is not ready. */
  let lastCheck: HostCheck | null = null;
  let checkWaiters: (() => void)[] = [];
  /** Wakes every real-time wait at once on stop(). */
  let wakeAll: (() => void)[] = [];
  // The cache files are local, so limits are read even while the T3 server does not answer.
  const limits = createLimitReporter({
    hostIds: () => [adapter.hostId],
    read: (hostId) => adapter.limits(hostId),
    deliver: async (_hostId, readings) => {
      await server.reportLimits(readings);
    },
    ...(options.limitsEveryMs === undefined ? {} : { everyMs: options.limitsEveryMs }),
    log,
  });

  /** Archives the job's run thread and stores where it stands; no run thread stays in the T3 sidebar. */
  async function archive(jobId: string, runId: string, handle: RunHandle | null): Promise<void> {
    if (!handle?.threadId) return;
    const result = await adapter.archive(handle);
    await server.setArchive(jobId, result.state, result.detail);
    if (result.state !== 'archived') {
      log.warn({ runId, threadId: handle.threadId, ...result }, 'run thread not archived');
    }
  }

  /** Turn metrics, once the turn row exists. A metric never fails a run or keeps it from archiving. */
  async function storeMetrics(jobId: string, runId: string, ordinal: number | null): Promise<void> {
    if (ordinal === null) return;
    try {
      const report = adapter.turnMetrics(runId, ordinal);
      if (report.stateDbProblemIsNew && report.stateDbProblem) {
        log.warn({ hostId: adapter.hostId, runId }, report.stateDbProblem);
      }
      const stored = await server.recordMetrics(jobId, report);
      if (stored.subagentsWhileOff) {
        log.warn({ runId }, 'the turn used subagents although the run had them off');
      }
    } catch (err) {
      log.warn({ err, runId }, 'storing the turn metrics failed; the run keeps its output');
    }
  }

  /** A release on the job's last attempt fails it in the queue; the run must then end too. */
  async function gaveUpError(
    jobId: string,
    outcome: RunJobOutcome<unknown>,
  ): Promise<string | null> {
    if (outcome.kind !== 'released') return null;
    const state = await server.jobState(jobId);
    return state?.status === 'failed' ? (state.error ?? outcome.reason) : null;
  }

  async function runFirstTurn(
    slotId: string,
    job: Extract<RunnerWork, { kind: 'run' }>['job'],
  ): Promise<TickResult> {
    let delivered: RunHandle | null = null;
    const outcome = await processRunJob(depsFor(slotId), job, async (j, handle, collected) => {
      await server.deliverRun(j.jobId, slotId, handle, collected);
      delivered = handle;
    });

    const gaveUp = await gaveUpError(job.jobId, outcome);
    if (outcome.kind === 'completed') {
      const handle: RunHandle = delivered ?? outcome.handle;
      await storeMetrics(job.jobId, job.runId, handle.turn.ordinal);
      await archive(job.jobId, job.runId, handle);
    } else if (outcome.kind === 'failed' || gaveUp !== null) {
      const handle = adapter.handleFor(job.runId);
      const end = handle
        ? adapter.turnEnd(job.runId, handle.turn.ordinal)
        : { end: null, reason: null };
      await server.recordRunFailure(
        job.jobId,
        handle,
        end.end ?? 'failed',
        outcome.kind === 'failed' ? outcome.error : gaveUp!,
      );
      await storeMetrics(job.jobId, job.runId, handle?.turn.ordinal ?? null);
      // Without an interrupt the turn may still finish in T3; the host loop looks for its answer.
      if (end.end === 'abandoned') lateWatch.watch(job.runId);
      // Failed, abandoned and needs-approval runs are archived too: no run thread stays in the sidebar.
      await archive(job.jobId, job.runId, handle);
    } else {
      log.warn({ runId: job.runId, ...outcome }, 'run job handed back');
    }
    return { kind: 'job', runId: job.runId, outcome };
  }

  async function runFollowUp(
    slotId: string,
    job: FollowUpJob,
    parent: FollowUpParent | null,
  ): Promise<TickResult> {
    // Assigned inside the resolve callback, which control-flow analysis does not follow.
    let sent = null as RunHandle | null;
    const outcome = await driveJob(
      depsFor(slotId),
      job,
      async () => {
        if (!parent) {
          throw new FollowUpRefusedError(
            `The parent output ${job.parentOutputId} or its file under DATA_DIR is missing, so there is ` +
              'nothing to put back in the run folder.',
          );
        }
        // Unarchived by the send: until the thread is archived again, the run board lists it as pending.
        await server.setArchive(job.jobId, 'pending', 'unarchived for a follow-up');
        sent = await sendFollowUp(adapter, {
          runId: job.runId,
          threadId: job.threadId,
          ordinal: job.ordinal,
          message: job.message,
          parentHtml: parent.html,
          parentSha256: parent.sha256,
        });
        return { ok: true, handle: sent, how: 'sent' };
      },
      async (j, handle, collected) => {
        await server.deliverFollowUp(j.jobId, slotId, handle, collected);
      },
    );

    const gaveUp = await gaveUpError(job.jobId, outcome);
    const fallback = (): RunHandle => ({
      hostId: job.hostId,
      runId: job.runId,
      threadId: job.threadId,
      threadLink: null,
      turn: { ordinal: job.ordinal, t3RunId: null, requestedAt: now().toISOString() },
    });
    if (outcome.kind === 'completed') {
      await storeMetrics(job.jobId, job.runId, job.ordinal);
      await archive(job.jobId, job.runId, outcome.handle);
    } else if (outcome.kind === 'failed' || gaveUp !== null) {
      // A turn row only when the message went out; a follow-up refused before that shows as a failed job.
      const handle = adapter.handleFor(job.runId);
      if (handle && handle.turn.ordinal === job.ordinal) {
        const end = adapter.turnEnd(job.runId, job.ordinal).end;
        const { stored } = await server.recordFollowUpFailure(
          job.jobId,
          handle,
          end ?? 'failed',
          outcome.kind === 'failed' ? outcome.error : gaveUp!,
        );
        if (stored) await storeMetrics(job.jobId, job.runId, job.ordinal);
      }
      await archive(job.jobId, job.runId, sent ?? handle ?? fallback());
    } else {
      log.warn({ runId: job.runId, ...outcome }, 'follow-up job handed back');
    }
    return { kind: 'followup', runId: job.runId, outcome };
  }

  /**
   * A judge run (ADR 0019): stage the inputs through the job's signed URLs, then find or start the thread
   * with the brief as its message, exactly as a run's first turn, and hand the judge's last message to the server.
   */
  async function runJudge(slotId: string, job: JudgeJob): Promise<TickResult> {
    const asRun = judgeRunJob(job);
    const deps = depsFor(slotId);
    let verdict = null as JudgeVerdict | null;
    const outcome = await driveJob<typeof asRun, JudgeReply>(
      deps,
      asRun,
      async () => {
        await stageJudgeInputs(server, adapter.root, job);
        return resolveRunHandle(deps, asRun);
      },
      async (j, handle, collected) => {
        verdict = await server.deliverJudge(
          j.jobId,
          slotId,
          handle,
          collected.reply,
          collected.reportedModel,
        );
      },
      (handle) => adapter.lastReply(handle),
    );

    const gaveUp = await gaveUpError(job.jobId, outcome);
    if (outcome.kind === 'completed') {
      await storeMetrics(job.jobId, job.runId, outcome.handle.turn.ordinal);
      await archive(job.jobId, job.runId, outcome.handle);
      if (verdict?.stored === 'invalid') {
        log.warn({ runId: job.runId, error: verdict.error }, 'the judge answered off the schema');
      }
    } else if (outcome.kind === 'failed' || gaveUp !== null) {
      const handle = adapter.handleFor(job.runId);
      const end = handle
        ? adapter.turnEnd(job.runId, handle.turn.ordinal)
        : { end: null, reason: null };
      await server.recordJudgeFailure(
        job.jobId,
        handle,
        end.end ?? 'failed',
        outcome.kind === 'failed' ? outcome.error : gaveUp!,
      );
      await storeMetrics(job.jobId, job.runId, handle?.turn.ordinal ?? null);
      await archive(job.jobId, job.runId, handle);
    } else {
      log.warn({ runId: job.runId, ...outcome }, 'judge job handed back');
    }
    return { kind: 'judge', runId: job.runId, outcome, verdict };
  }

  /**
   * The host's chores, once per host: T3's health, the capabilities when due or asked for, the archive
   * retry pass and the late watch. Every slot claims only while the last check found T3 healthy.
   */
  async function checkHost(): Promise<HostCheck> {
    const health = await adapter.health(adapter.hostId);
    const hello = await server.reportHealth(health);
    if (!health.ok) return settleCheck({ healthy: false, problem: health.problem });

    const due =
      capabilitiesAt === null || now().getTime() - capabilitiesAt >= CAPABILITIES_EVERY_MS;
    if (due || hello.wantCapabilities) {
      try {
        const seeded = await server.reportCapabilities(await adapter.capabilities(adapter.hostId));
        capabilitiesAt = now().getTime();
        if (seeded.accounts || seeded.targets)
          log.info({ hostId: adapter.hostId, ...seeded }, 'targets seeded');
      } catch (err) {
        log.warn({ err }, 'reading or reporting the T3 caches failed; targets not refreshed');
      }
    }

    // On the host loop, so it also runs while every slot drives a turn; at most a few threads per pass.
    try {
      await archiveRetry.maybePass();
    } catch (err) {
      log.warn({ err }, 'the archive retry pass failed; the next one tries again');
    }
    try {
      await lateWatch.maybePass();
    } catch (err) {
      log.warn({ err }, 'the late watch pass failed; the next one tries again');
    }
    return settleCheck({ healthy: true, problem: null });
  }

  function settleCheck(check: HostCheck): HostCheck {
    lastCheck = check;
    const waiting = checkWaiters;
    checkWaiters = [];
    for (const wake of waiting) wake();
    return check;
  }

  /** Resolves after the next host check, or on stop(). */
  function nextCheck(): Promise<void> {
    return new Promise<void>((resolve) => checkWaiters.push(resolve));
  }

  /** A real-time wait that stop() ends early. Not `sleep`, which tests replace with a clock that does not wait. */
  function pause(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        wakeAll = wakeAll.filter((w) => w !== wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      wakeAll.push(wake);
    });
  }

  /** One claim under the slot's worker id and, when it got work, the whole job: drive, deliver, archive. */
  async function claimAndDrive(slotId: string): Promise<TickResult> {
    const work = await server.claim(slotId, claimWaitMs);
    if (!work) return { kind: 'idle' };
    const { runId, jobId } = work.job;
    // Another job of this run is still at work in this process (its archive, or the retry pass): this one waits.
    const waits = runWork.has(runId);
    return exclusive<TickResult>(runId, async () => {
      if (waits) {
        // A follow-up unarchives and sends before its first holder-checked call, so a lease that ran out during the
        // wait must be caught here: by now the job may be another slot's, which sends it under its own lease.
        const beat = await server.heartbeat(jobId, slotId);
        if (!beat.ok) {
          log.warn({ runId, jobId, reason: beat.reason }, 'job lost its lease while it waited');
          const outcome = { kind: 'lost-lease', reason: beat.reason } as const;
          if (work.kind === 'judge') return { kind: 'judge', runId, outcome, verdict: null };
          if (work.kind === 'run') return { kind: 'job', runId, outcome };
          return { kind: 'followup', runId, outcome };
        }
      }
      if (work.kind === 'judge') return runJudge(slotId, work.job);
      return work.kind === 'run'
        ? runFirstTurn(slotId, work.job)
        : runFollowUp(slotId, work.job, work.parent);
    });
  }

  /** A lasting error (a revoked token): every loop stops and `onFatal` hears it once. */
  function fatal(err: unknown): boolean {
    if (!options.isFatal?.(err)) return false;
    if (!stopped) {
      stopAll();
      options.onFatal?.(err);
    }
    return true;
  }

  async function hostLoop(gen: number): Promise<void> {
    while (!stopped && gen === generation) {
      try {
        const check = await checkHost();
        if (!check.healthy) log.warn({ problem: check.problem }, 'T3 not ready');
      } catch (err) {
        if (fatal(err)) return;
        log.error({ err }, 'T3 host check failed');
        // The slots wait for a check that went through; they learn of this one as not ready.
        settleCheck({ healthy: false, problem: err instanceof Error ? err.message : String(err) });
      }
      if (!stopped) await pause(idleMs);
    }
  }

  async function slotLoop(gen: number, slot: number): Promise<void> {
    const slotId = slotWorkerId(workerId, slot);
    while (!stopped && gen === generation) {
      if (!lastCheck?.healthy) {
        await nextCheck();
        continue;
      }
      try {
        const result = await claimAndDrive(slotId);
        if (result.kind === 'idle') await pause(claimWaitMs > 0 ? AFTER_EMPTY_POLL_MS : idleMs);
      } catch (err) {
        if (fatal(err)) return;
        // One slot's failure ends only its own job; the others keep driving theirs.
        log.error({ err, slot }, 'T3 runner slot failed');
        await pause(idleMs);
      }
    }
  }

  function stopAll(): void {
    stopped = true;
    limits.stop();
    const waiting = [...checkWaiters, ...wakeAll];
    checkWaiters = [];
    wakeAll = [];
    for (const wake of waiting) wake();
  }

  return {
    /**
     * One full pass on slot 1, for tests and one-off use: a fresh host check, then one claim and its job. The
     * running loop (start) does the same work spread over the host loop and the slots.
     */
    async tick(): Promise<TickResult> {
      const check = await checkHost();
      if (!check.healthy) return { kind: 'unhealthy', problem: check.problem };
      return claimAndDrive(slotWorkerId(workerId, 1));
    },
    limits,
    archiveRetry,
    lateWatch,
    slots,
    /** The worker ids the slots claim under, slot 1 first. */
    workerIds: () => Array.from({ length: slots }, (_, i) => slotWorkerId(workerId, i + 1)),
    start() {
      stopped = false;
      lastCheck = null;
      const gen = ++generation;
      limits.start();
      void hostLoop(gen);
      for (let slot = 1; slot <= slots; slot++) void slotLoop(gen, slot);
    },
    /**
     * Stops claiming in every slot and the host loop. A turn in flight runs on to its end as before; in the
     * standalone runner the process exits instead, and the job's lease runs out so the next claim finds its thread.
     */
    stop() {
      stopAll();
    },
  };
}

export type RunnerLoop = ReturnType<typeof createRunnerLoop>;
