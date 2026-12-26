// Runs launched batches through the FakeAdapter inside the server process, so the launch dialog, the run board,
// the output view, follow-ups and captures work end to end without T3 and without spending limits. Off unless ARTSCII_FAKE_LAUNCHER=1.
//
// The fake hosts get a `fake-` prefix (`fake-notebook`, ...): their runs and targets land in the same tables as
// real ones, and a fake run must never pass for a run on the real host. The runner stores the canned answer
// through the T3 delivery, like a real output, and flags every run it claims first (FAKE_RUN_FLAG_REASON), so
// countedRun() keeps the canned tulip out of results, scoring and every count. The run board and the capture
// sweep add fake runs back (fakeRun() in runs/counted.ts).
//
// Judge jobs go through the server's runner service like a real runner's: the claim signs the input
// URLs, the runner package's staging fetches each input through its URL into a run folder under
// DATA_DIR/fake-runner/, and the canned answer (fake-judge.ts) is built from the brief and the staged files only.
// The judge run is flagged like every fake run, so its score never counts.
import path from 'node:path';
import { judgeRunJob, type JudgeJob, type JudgeVerdict } from '@artscii/shared/judges';
import type {
  AccountLimit,
  CollectedOutput,
  HostHealth,
  RunHandle,
  RunJob,
} from '@artscii/shared/launcher';
import type { FollowUpJob } from '@artscii/shared/followups';
import { FAKE_HOST_PREFIX, type RunStatus } from '@artscii/shared/runs';
import { stageJudgeInputs } from '@artscii/runner/judge-staging/stage';
import { createLimitReporter, type LimitReporter } from '@artscii/runner/limits';
import type { RunnerRoot } from '@artscii/runner/t3cli/runner-root';
import type { Db } from '../db/database.ts';
import { createFollowUpStore, readRun } from '../followups/store.ts';
import { answerOf, claimFollowUp } from '../followups/worker.ts';
import type { JobQueue } from '../jobs/queue.ts';
import { recordLimits } from '../limits/store.ts';
import { createFakeAdapter, type FakeAdapter } from '../launcher/fake-adapter.ts';
import { FAKE_HOSTS, type FakeHost } from '../launcher/fake-capabilities.ts';
import {
  driveJob,
  processRunJob,
  resolveRunHandle,
  type RunJobOutcome,
} from '../launcher/run-job.ts';
import { createT3Delivery } from '../launcher/t3cli.ts';
import { createRunnerService } from '../runner-api/service.ts';
import { FAKE_RUN_FLAG_REASON } from '../runs/counted.ts';
import type { LauncherDirectory } from './directory.ts';
import { FAKE_OFF_SCHEMA_JUDGE_HOST, fakeJudgeReply } from './fake-judge.ts';

type Env = Record<string, string | undefined>;

export function fakeLauncherEnabled(env: Env = process.env): boolean {
  return /^(1|true|on|yes)$/i.test(env.ARTSCII_FAKE_LAUNCHER?.trim() ?? '');
}

/**
 * The moment the canned limit readings were written for (fake-capabilities.ts: Claude 2's reading is "older than 15
 * minutes" at 10:00). The fake runner moves every time in them by now minus this, so the demo shows the same
 * states on any day: Claude 4 and Claude 1 OK, Claude 3 SAVE, Claude 2 STALE, Antigravity and DeepSeek UNKNOWN.
 */
export const FAKE_LIMITS_AT = '2026-11-26T10:00:00.000Z';

const shift = (iso: string | null, ms: number) =>
  iso === null ? null : new Date(Date.parse(iso) + ms).toISOString();

/** A canned reading as if the cache had been read at `now`. */
export function rebaseFakeLimit(limit: AccountLimit, now: Date): AccountLimit {
  const ms = now.getTime() - Date.parse(FAKE_LIMITS_AT);
  const window = (w: AccountLimit['fiveHour']) =>
    w === null ? null : { ...w, resetsAt: shift(w.resetsAt, ms) };
  return {
    ...limit,
    checkedAt: shift(limit.checkedAt, ms),
    fiveHour: window(limit.fiveHour),
    week: window(limit.week),
  };
}

/** The canned accounts' labels by account key, for the limit gate: they have no `account` rows. */
export function fakeAccountLabels(): Map<string, string> {
  const labels = new Map<string, string>();
  for (const host of Object.values(FAKE_HOSTS)) {
    for (const c of host.capabilities) if (c.accountKey) labels.set(c.accountKey, c.label.trim());
  }
  return labels;
}

/** The canned hosts of fake-capabilities.ts under `fake-` ids. */
export function fakeHosts(): Record<string, FakeHost> {
  return Object.fromEntries(
    Object.entries(FAKE_HOSTS).map(([id, host]) => [`${FAKE_HOST_PREFIX}${id}`, host]),
  );
}

/** What the run board's archive column says for a fake run: there is no T3 thread to archive. */
export const FAKE_ARCHIVE_DETAIL =
  'fake thread: the fake launcher keeps it in memory, nothing to archive in T3';

export interface FakeRunnerOptions {
  db: Db;
  queue: JobQueue;
  directory: LauncherDirectory;
  /** Where the canned outputs go, as for every other output (DATA_DIR/outputs/...). */
  dataDir: string;
  maxOutputBytes: number;
  adapter?: FakeAdapter;
  /** How long a fake turn runs. Default 4 s, long enough to watch a run go from queued to running to done. */
  delayMs?: number;
  /** Idle wait between claims, and the poll interval while a turn runs. */
  pollMs?: number;
  limitsEveryMs?: number;
  /** The key of judge input URLs; the server passes the one its runner routes use. Random when left out. */
  judgeInputKey?: Buffer;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  log?: { warn(obj: object, msg: string): void };
}

/** Where the fake runner stages judge inputs: DATA_DIR/fake-runner/runs/<run-id>/. */
export const FAKE_RUNNER_DIR = 'fake-runner';

/**
 * The fake runner's folders. Only `runs` is used, for staged judge inputs. Under DATA_DIR, which may sit inside the
 * checkout: unlike a real runner root (prepareRunnerRoot refuses one there), no agent ever works in it.
 */
function fakeRunnerRoot(dataDir: string): RunnerRoot {
  const root = path.resolve(dataDir, FAKE_RUNNER_DIR);
  const sub = (name: string) => path.join(root, name);
  return {
    root,
    home: sub('home'),
    runs: sub('runs'),
    archive: sub('archive'),
    state: sub('state'),
    config: sub('config'),
  };
}

export interface FakeRunner {
  adapter: FakeAdapter;
  hostIds: string[];
  /** Stores the canned limit readings every minute, rebased to now (FAKE_LIMITS_AT). */
  limits: LimitReporter;
  /**
   * One pass per host: check health, claim at most one job (a first turn, else a follow-up, else a judge run), run
   * it to its end. For tests.
   */
  tick(hostId: string): Promise<'unhealthy' | 'idle' | 'ran'>;
  start(): void;
  stop(): void;
}

export function createFakeRunner(options: FakeRunnerOptions): FakeRunner {
  const { db, queue, directory } = options;
  const now = options.now ?? (() => new Date());
  // Unref'd, so a sleeping loop does not keep the process alive after the server closed.
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref()));
  const pollMs = options.pollMs ?? 1000;
  const hosts = fakeHosts();
  const adapter =
    options.adapter ?? createFakeAdapter({ hosts, delayMs: options.delayMs ?? 4000, now });
  const hostIds = Object.keys(hosts).sort();
  let stopped = true;
  // Registered at once, so the dialog lists the fake hosts and settings can name them before the first tick.
  for (const id of hostIds) directory.register(id, adapter);

  // Offline hosts report too: a real runner reads its local cache files whether or not T3 answers.
  const limits = createLimitReporter({
    hostIds: () => hostIds,
    read: async (hostId) => (await adapter.limits(hostId)).map((l) => rebaseFakeLimit(l, now())),
    deliver: (hostId, readings) => {
      recordLimits(db, hostId, readings, now());
    },
    ...(options.limitsEveryMs === undefined ? {} : { everyMs: options.limitsEveryMs }),
    ...(options.log ? { log: options.log } : {}),
  });

  const delivery = createT3Delivery({
    db,
    dataDir: options.dataDir,
    maxOutputBytes: options.maxOutputBytes,
    now,
  });
  const followUps = createFollowUpStore({ db, dataDir: options.dataDir, now });
  // Judge jobs go through the same service a real runner reaches (in process or over HTTP), so the signed input
  // URLs, the host check on every job and the answer's validation all run as they would for a T3 host.
  const service = createRunnerService({
    db,
    queue,
    dataDir: options.dataDir,
    maxOutputBytes: options.maxOutputBytes,
    now,
    sleep,
    ...(options.judgeInputKey ? { judgeInputKey: options.judgeInputKey } : {}),
  });
  const root = fakeRunnerRoot(options.dataDir);
  // Before the first turn starts, so no turn, output or metric of a fake run is ever unflagged. Keeps an earlier
  // flag, as setRunFlag does.
  const flagFake = db.prepare(
    'UPDATE run SET flagged_at = @at, flag_reason = @reason WHERE id = @runId AND flagged_at IS NULL',
  );

  const workerOf = (hostId: string) => `fake-runner:${hostId}`;
  const deps = (hostId: string) => ({
    queue,
    launcher: adapter,
    workerId: workerOf(hostId),
    now,
    sleep,
    pollMs,
  });

  function threadOf(runId: string): RunHandle | null {
    for (const t of adapter.threads.values()) {
      if (t.runId === runId) {
        return {
          hostId: t.hostId,
          runId: t.runId,
          threadId: t.threadId,
          threadLink: t.threadLink,
          turn: t.turns.at(-1)!,
        };
      }
    }
    return null;
  }

  /** How a turn that did not end done ended: needs-approval when the adapter says so, else failed. */
  async function endStatus(
    handle: RunHandle | null,
  ): Promise<Extract<RunStatus, 'failed' | 'needs-approval'>> {
    if (!handle) return 'failed';
    const s = await adapter.status(handle);
    return s.state === 'needs-approval' ? 'needs-approval' : 'failed';
  }

  /** A failed job, or one released on its last claim (the T3 runner's rule, launcher/t3cli.ts). */
  function failure(jobId: string, outcome: RunJobOutcome<unknown>): string | null {
    if (outcome.kind === 'failed') return outcome.error;
    if (outcome.kind === 'released' && queue.get(jobId)?.status === 'failed') {
      return queue.get(jobId)?.error ?? outcome.reason;
    }
    return null;
  }

  /** A first turn: start a fake thread, store the canned answer as the run's output. */
  async function runTurn(hostId: string, job: RunJob): Promise<void> {
    db.transaction(() => {
      flagFake.run({ runId: job.runId, at: now().toISOString(), reason: FAKE_RUN_FLAG_REASON });
      delivery.markRunning(job.runId);
    })();
    const outcome = await processRunJob(deps(hostId), job, (j, handle, collected) => {
      delivery.deliver(j, handle, collected);
    });
    const error = failure(job.jobId, outcome);
    if (outcome.kind === 'completed') {
      delivery.setArchive(job.runId, 'archived', FAKE_ARCHIVE_DETAIL);
    } else if (error !== null) {
      const handle = threadOf(job.runId);
      delivery.recordFailure(job, handle, await endStatus(handle), error);
      delivery.setArchive(job.runId, 'archived', FAKE_ARCHIVE_DETAIL);
    } else {
      options.log?.warn({ runId: job.runId, ...outcome }, 'fake run job handed back');
    }
  }

  /** The fake thread of a follow-up's run, rebuilt when the server restarted since its first turn. */
  function followUpThread(job: FollowUpJob): RunHandle {
    const run = readRun(db, job.runId);
    if (!run) {
      throw Object.assign(new Error(`Run ${job.runId} has a follow-up job but no run row.`), {
        permanent: true,
      });
    }
    return adapter.adopt({
      threadId: job.threadId,
      threadLink: run.t3_thread_link,
      hostId: job.hostId,
      runId: job.runId,
      model: run.model,
      lastOrdinal: job.ordinal - 1,
    });
  }

  /** A follow-up: a new turn on the fake thread, answered with the same canned tulip. */
  async function followUpTurn(hostId: string, job: FollowUpJob): Promise<void> {
    let sent = null as RunHandle | null;
    const turnArgs = (handle: RunHandle) => ({
      runId: job.runId,
      ordinal: job.ordinal,
      parentOutputId: job.parentOutputId,
      parentRound: job.parentRound,
      text: job.text,
      message: job.message,
      footerVersion: job.footerVersion,
      t3RunId: handle.turn.t3RunId,
      requestedAt: handle.turn.requestedAt,
    });
    const store = (handle: RunHandle, collected: CollectedOutput) =>
      followUps.storeTurn({
        ...turnArgs(handle),
        reportedModel: collected.ok ? collected.reportedModel : null,
        answer: answerOf(collected, options.maxOutputBytes),
      });
    const outcome = await driveJob(
      deps(hostId),
      job,
      async () => {
        const thread = followUpThread(job);
        const turn = await adapter.followUp(thread, job.message);
        sent = { ...thread, turn };
        return { ok: true, handle: sent, how: 'sent' };
      },
      (_j, handle, collected) => {
        store(handle, collected);
      },
    );
    const error = failure(job.jobId, outcome);
    if (error !== null) {
      // A turn row only when the message went out, as for a T3 follow-up (followups/worker.ts); a follow-up
      // refused before that shows as a failed job.
      if (sent && !followUps.hasTurn(job.runId, job.ordinal)) {
        const status = await endStatus(sent);
        followUps.storeTurn({
          ...turnArgs(sent),
          reportedModel: null,
          answer: { ok: false, status, error },
        });
      }
    } else if (outcome.kind !== 'completed') {
      options.log?.warn({ runId: job.runId, ...outcome }, 'fake follow-up job handed back');
    }
  }

  /**
   * A judge run: stage the inputs through the job's signed URLs like the real runner (runner/src/client/
   * loop.ts), find or start a fake thread with the brief, and answer from the brief and the staged files only.
   */
  async function judgeTurn(hostId: string, job: JudgeJob): Promise<void> {
    const server = service.forHost(hostId);
    flagFake.run({ runId: job.runId, at: now().toISOString(), reason: FAKE_RUN_FLAG_REASON });
    const asRun = judgeRunJob(job);
    const judgeDeps = { ...deps(hostId), queue: server };
    let folder = '';
    let verdict = null as JudgeVerdict | null;
    const outcome = await driveJob(
      judgeDeps,
      asRun,
      async () => {
        folder = await stageJudgeInputs(server, root, job);
        return resolveRunHandle(judgeDeps, asRun);
      },
      async (j, handle, collected: { reply: string; reportedModel: string | null }) => {
        verdict = await server.deliverJudge(
          j.jobId,
          workerOf(hostId),
          handle,
          collected.reply,
          collected.reportedModel,
        );
      },
      async () => ({
        reply: fakeJudgeReply(job.message, folder, hostId === FAKE_OFF_SCHEMA_JUDGE_HOST),
        reportedModel: job.target.model,
      }),
    );
    const error = failure(job.jobId, outcome);
    if (outcome.kind === 'completed') {
      server.setArchive(job.jobId, 'archived', FAKE_ARCHIVE_DETAIL);
      if (verdict?.stored === 'invalid') {
        options.log?.warn(
          { runId: job.runId, error: verdict.error },
          'fake judge answered off the schema',
        );
      }
    } else if (error !== null) {
      const handle = threadOf(job.runId);
      server.recordJudgeFailure(job.jobId, handle, await endStatus(handle), error);
      server.setArchive(job.jobId, 'archived', FAKE_ARCHIVE_DETAIL);
    } else {
      options.log?.warn({ runId: job.runId, ...outcome }, 'fake judge job handed back');
    }
  }

  async function tick(hostId: string): Promise<'unhealthy' | 'idle' | 'ran'> {
    let health: HostHealth;
    try {
      health = await adapter.health(hostId);
    } catch (err) {
      health = {
        hostId,
        ok: false,
        t3Version: null,
        checkedAt: now().toISOString(),
        problem: err instanceof Error ? err.message : String(err),
      };
    }
    directory.noteHealth(health);
    if (!health.ok) return 'unhealthy';

    // Every claim goes through the queue's limit gate: a follow-up and a judge run are turns too
    // (TURN_JOB_KINDS). The order is the runner service's: first turns, then follow-ups, then judge runs.
    const job = queue.claimRun(workerOf(hostId), hostId);
    if (job) {
      await runTurn(hostId, job);
      return 'ran';
    }
    const followUp = claimFollowUp(queue, workerOf(hostId), hostId);
    if (followUp) {
      await followUpTurn(hostId, followUp);
      return 'ran';
    }
    const judge = service.forHost(hostId).claimJudge(workerOf(hostId));
    if (!judge) return 'idle';
    await judgeTurn(hostId, judge);
    return 'ran';
  }

  async function loop(hostId: string): Promise<void> {
    while (!stopped) {
      let result: Awaited<ReturnType<typeof tick>> = 'idle';
      try {
        result = await tick(hostId);
      } catch (err) {
        options.log?.warn({ err, hostId }, 'fake runner tick failed');
      }
      // An offline fake host is checked less often, like a real runner waiting for T3.
      if (result !== 'ran') await sleep(result === 'unhealthy' ? 15_000 : pollMs);
    }
  }

  return {
    adapter,
    hostIds,
    limits,
    tick,
    start() {
      if (!stopped) return;
      stopped = false;
      limits.start();
      for (const id of hostIds) void loop(id);
    },
    stop() {
      stopped = true;
      limits.stop();
    },
  };
}
