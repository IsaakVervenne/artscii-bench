// T3CliAdapter (ADR 0001): the `RunLauncher` that drives one host's T3 through the
// `t3` CLI. One T3 project per run, find before start, poll `thread show` until `activeRunId` is null and T3 waits
// on no background task (./turn-runs.ts), the agentic collection rules, and `/mcp` for the three things the CLI cannot do (interrupt, archive, unarchive).
//
// The run-job driver (runner/src/client/drive.ts) releases a job on any thrown error and fails it for
// good only when `find` returns null for a thread the job already reported. So `find` returns null only when T3
// answers, is healthy, and still says "no such thread" after a few tries with backoff. Everything else (T3
// closed, starting up, the CLI timing out) throws, and the job is retried later.
import { copyFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  runThreadTitle,
  type CollectedOutput,
  type HostHealth,
  type HostId,
  type RunHandle,
  type RunJob,
  type RunLauncher,
  type TurnHandle,
  type TurnStatus,
} from '@artscii/shared/launcher';
import type { HostConfig } from '@artscii/shared/host-config';
import type { TurnLimit } from '@artscii/shared/metrics';
import { capabilitiesFromCaches, limitsFromCaches, readCaches } from '../caches/capabilities.ts';
import { hostConfigFingerprint, instanceHomeOf } from '../hostconfig/fingerprint.ts';
import {
  combineRunMetrics,
  type StateDbReader,
  type StateDbTurnMetrics,
} from '../statedb/reader.ts';
import type { T3Cli } from './cli.ts';
import { collectAgentic, newestChangeMs, snapshotFolder, type FencedCollector } from './collect.ts';
import { STAGED_PARENT_FILE } from './followup.ts';
import { TURN_TIMEOUTS } from './config.ts';
import { T3NotReadyError, ThreadGoneError } from './errors.ts';
import type { OrganizeAction, T3Mcp } from './mcp.ts';
import {
  newTurn,
  readRunState,
  writeRunState,
  type LateOutcome,
  type RunState,
  type TurnRecord,
} from './run-state.ts';
import { archiveFolder, runFolder, stateFile, type RunnerRoot } from './runner-root.ts';
import type { T3ThreadShow } from './schemas.ts';
import { turnRunIds, waitsInT3 } from './turn-runs.ts';

/** Plan section 8.1: the health check must answer within 10 s. */
export const HEALTH_TIMEOUT_MS = 10_000;
/** Tries after "no such thread" before believing it, while T3 is healthy (a server that just started may lag). */
export const GONE_BACKOFF_MS = [2_000, 5_000, 15_000] as const;
/** How long to wait for `activeRunId` to clear after an interrupt before giving up on it. */
export const INTERRUPT_WAIT_MS = 2 * 60 * 1000;
/**
 * How long `status` reports a turn as still running while T3 does not answer, before it throws and the job is
 * released. A T3 restart in the middle of a 30-minute turn should not spend one of the job's three attempts.
 */
export const NOT_READY_GRACE_MS = 3 * 60 * 1000;
export const RUNNER_HOME_TITLE = 'ArtSCII runner home';

export interface T3CliAdapterOptions {
  hostId: HostId;
  cli: T3Cli;
  root: RunnerRoot;
  /** Where `caches/` lives. */
  t3Home: string;
  /** Null without the `/mcp` sign-in; then nothing is interrupted and every run thread is "archive pending". */
  mcp: T3Mcp | null;
  /** Why `mcp` is null, for the messages the user sees. */
  mcpUnavailable?: string;
  fenced: FencedCollector;
  /** T3's state DB, for times, tokens and tool use. Null or absent: those metrics stay empty. */
  stateDb?: StateDbReader | null;
  /** The user's home on the T3 host, where the providers' global config lives. Default: `os.homedir()`. */
  userHome?: string;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  timeouts?: { agenticMs: number; oneShotMs: number; approvalGraceMs: number };
  goneBackoffMs?: readonly number[];
  interruptWaitMs?: number;
  notReadyGraceMs?: number;
  healthTimeoutMs?: number;
}

export type ArchiveState = 'archived' | 'settled' | 'pending';
export interface ArchiveOutcome {
  state: ArchiveState;
  /** Why it is not archived: what failed, or that `/mcp` is not signed in. */
  detail: string | null;
}

export interface TurnEnd {
  /** Set when the runner ended the turn itself: past its timeout, or stuck on an approval. */
  end: 'abandoned' | 'needs-approval' | null;
  reason: string | null;
}

/**
 * What one look at an abandoned turn's thread found. `done` means T3 reports the very turn the runner
 * abandoned as completed: collect it as usual and hand it to the server. `settled` is recorded in the state file
 * already; the watch is over for that run.
 */
export type LateCheck =
  | { state: 'running' }
  /** T3 did not answer, or the look failed: try again on a later pass. */
  | { state: 'unknown'; detail: string }
  /** `note` says that a later message on the thread did not touch the answer; it goes with the output's warnings. */
  | { state: 'done'; handle: RunHandle; note: string | null }
  | { state: 'settled'; outcome: LateOutcome; detail: string };

/**
 * How much later than the start of the first later T3 run a run-folder file may be modified and still count
 * as the abandoned turn's own. Both times come from the same host's clock, so this is not for clock skew: some file
 * systems keep modification times in steps (FAT's are 2 s), and T3 stamps `startedAt` when it starts the provider,
 * not to the millisecond a file write would see. A later agent cannot write a file within 2 s of its run starting:
 * it has to read the message and call a tool first.
 */
export const LATE_FILE_SLACK_MS = 2_000;

/** One turn's metrics: what the runner measured, and what T3's state DB says. */
export interface TurnMetricsReport {
  /** From start or send until `status` saw the turn end; null when the runner never saw it end. */
  wallMs: number | null;
  settledAt: string | null;
  limitBefore: TurnLimit | null;
  limitAfter: TurnLimit | null;
  stateDb: StateDbTurnMetrics | null;
  /** Why `stateDb` is null. */
  stateDbProblem: string | null;
  /** The state DB problem is new since the last good read, so the caller logs it (once, not every turn). */
  stateDbProblemIsNew: boolean;
  /** The host's global agent config when the turn was sent; null when it could not be read. */
  hostConfig: HostConfig | null;
}

export interface T3CliAdapter extends RunLauncher {
  readonly hostId: HostId;
  /** The runner's folders and CLI, for the follow-up step that puts the parent file back (./followup.ts). */
  readonly root: RunnerRoot;
  readonly cli: T3Cli;
  /**
   * `ordinal` is the turn the server reserved for this follow-up. It can skip numbers: a follow-up that
   * failed before T3 took it keeps its number, so a re-claimed job never mistakes another job's turn for its own.
   */
  followUp(h: RunHandle, message: string, ordinal?: number): Promise<TurnHandle>;
  /**
   * Records a follow-up turn that T3 already has but the runner never saved: the send reached T3 and then the
   * CLI timed out or the process died. `stagedSha256` is the parent that was staged as `index.html` before that
   * send, so an unchanged file is still not taken as the answer.
   */
  adoptFollowUp(runId: string, ordinal: number, t3RunId: string, stagedSha256: string): TurnHandle;
  /** Archives the run's thread through `/mcp`, settles it if that fails, else reports it as pending. */
  archive(h: RunHandle): Promise<ArchiveOutcome>;
  /** Whether `/mcp` is signed in on this host, so interrupt and archive can work at all. */
  readonly canOrganize: boolean;
  /**
   * Archives a thread that a run left "archive pending": looks at the thread in T3 first, then archives it
   * as `archive` does. A thread T3 reports as gone comes back `settled`, one already archived comes back
   * `archived`, and one with a turn running stays `pending`. Never sends, unarchives or starts anything.
   */
  retryArchive(threadId: string): Promise<ArchiveOutcome>;
  /**
   * The runs whose first turn this runner abandoned and the late watch has not settled yet, read from the
   * state files. A judge run (its state carries its own timeout) and a follow-up are not watched.
   */
  lateCandidates(): string[];
  /**
   * One look at the thread of a run's abandoned first turn. A turn still running past `graceMs` after it was
   * abandoned is settled as `expired`. Only `thread show`: never sends, interrupts, unarchives or starts anything.
   */
  lateCheck(runId: string, graceMs: number): Promise<LateCheck>;
  /** Records that the late watch is done with the run's abandoned turn, so no later pass looks again. */
  settleLate(runId: string, outcome: LateOutcome, detail: string | null): void;
  /** How the runner ended a turn, so a failed job can be stored as `abandoned` or `needs-approval`. */
  turnEnd(runId: string, ordinal: number): TurnEnd;
  /** The run's thread as the runner last recorded it, for runs whose job ended without a handle. */
  handleFor(runId: string): RunHandle | null;
  /** Wall time, limits and the state-DB metrics of one turn; never throws for a missing source. */
  turnMetrics(runId: string, ordinal: number): TurnMetricsReport;
  /**
   * The agent's last message of a finished turn, for a judge run: the server parses the answer from it.
   * A copy goes to the runner's archive, as a collected output does.
   */
  lastReply(h: RunHandle): Promise<{ reply: string; reportedModel: string | null }>;
}

/**
 * The turn the late watch is about: a generate run's first turn, ended by the runner as abandoned, on a known
 * thread, and not settled by the watch yet. A judge run carries its own timeout in the state file and is left out:
 * its answer goes through another delivery, which this does not cover.
 */
function lateWatchedTurn(state: RunState): TurnRecord | null {
  const turn = state.turns.at(-1);
  if (!turn || turn.ordinal !== 0 || state.turns.length !== 1) return null;
  if (state.timeoutMs !== null || !state.threadId) return null;
  return turn.end === 'abandoned' && turn.late === null ? turn : null;
}

const NO_MCP =
  'the runner has no /mcp sign-in on this host (see docs/t3-runner.md), so it cannot stop or ' +
  'archive T3 threads';

export function createT3CliAdapter(options: T3CliAdapterOptions): T3CliAdapter {
  const { hostId, cli, root, mcp, fenced } = options;
  const now = options.now ?? (() => new Date());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const timeouts = options.timeouts ?? TURN_TIMEOUTS;
  const backoff = options.goneBackoffMs ?? GONE_BACKOFF_MS;
  const interruptWaitMs = options.interruptWaitMs ?? INTERRUPT_WAIT_MS;
  const noMcp = options.mcpUnavailable ?? NO_MCP;
  const notReadyGraceMs = options.notReadyGraceMs ?? NOT_READY_GRACE_MS;
  const healthTimeoutMs = options.healthTimeoutMs ?? HEALTH_TIMEOUT_MS;
  const userHome = options.userHome ?? os.homedir();
  /** Run id → when `status` first found T3 not answering, in an unbroken row of polls. */
  const notReadySince = new Map<string, number>();

  function onHost(id: HostId): void {
    if (id !== hostId) {
      throw new Error(`This runner drives host "${hostId}", not "${id}".`);
    }
  }

  function load(runId: string): RunState | null {
    return readRunState(stateFile(root, runId));
  }

  function save(state: RunState): void {
    writeRunState(stateFile(root, state.runId), state);
  }

  function loadOrCreate(job: RunJob): RunState {
    const existing = load(job.runId);
    if (existing) {
      if (existing.providerInstanceId === null) {
        existing.providerInstanceId = job.target.providerInstanceId;
        save(existing);
      }
      return existing;
    }
    const state: RunState = {
      format: 1,
      runId: job.runId,
      mode: job.mode,
      threadId: job.threadId,
      threadLink: job.threadLink,
      providerInstanceId: job.target.providerInstanceId,
      timeoutMs: job.turnTimeoutMs ?? null,
      turns: [],
    };
    save(state);
    return state;
  }

  function mustLoad(runId: string): RunState {
    const state = load(runId);
    if (!state?.threadId) {
      throw new Error(
        `The runner has no record of a thread for run ${runId}; queue the run again.`,
      );
    }
    return state;
  }

  /** The record of `ordinal`, made from the thread when the runner never saw the turn start (found by title). */
  function turnOf(state: RunState, ordinal: number, show: T3ThreadShow | null): TurnRecord {
    let turn = state.turns.find((t) => t.ordinal === ordinal);
    if (!turn) {
      turn = newTurn(
        ordinal,
        show?.thread.latestRunId ?? null,
        show?.thread.createdAt ?? now().toISOString(),
        {},
      );
      state.turns.push(turn);
      save(state);
    } else if (turn.t3RunId === null && show?.thread.latestRunId) {
      turn.t3RunId = show.thread.latestRunId;
      save(state);
    }
    return turn;
  }

  /**
   * The usage windows of the account behind `instanceId`, from T3's caches. A missing or unreadable cache gives
   * null: limits are a metric, and a metric never stops a run.
   */
  function limitFor(instanceId: string | null): TurnLimit | null {
    if (!instanceId) return null;
    try {
      const limit = limitsFromCaches(hostId, readCaches(options.t3Home).instances).find((l) =>
        l.providerInstanceIds.includes(instanceId),
      );
      return limit
        ? {
            checkedAt: limit.checkedAt,
            fiveHour: limit.fiveHour,
            week: limit.week,
            unavailable: limit.unavailable,
          }
        : null;
    } catch {
      return null;
    }
  }

  /**
   * The fingerprint of the global config the instance's harness loads, taken when the turn is sent. Like a
   * limit it is a metric: a missing cache or folder gives null or fewer entries, never a failed run.
   */
  function hostConfigFor(instanceId: string | null): HostConfig | null {
    if (!instanceId) return null;
    try {
      const instance = readCaches(options.t3Home).instances.find(
        (i) => i.instanceId === instanceId,
      );
      if (!instance) return null;
      return hostConfigFingerprint({
        driver: instance.cache.driver,
        home: userHome,
        t3Home: options.t3Home,
        instanceHome: instanceHomeOf(options.t3Home, instanceId, userHome),
      });
    } catch {
      return null;
    }
  }

  /** Records when the turn ended and the limits right after, the first time `status` sees it end. */
  function markSettled(state: RunState, turn: TurnRecord): void {
    if (turn.settledAt) return;
    turn.settledAt = now().toISOString();
    turn.limitAfter = limitFor(state.providerInstanceId);
    save(state);
  }

  /** Records the runs T3 started itself to continue the turn, so its metrics cover them too. */
  function noteContinuedRuns(state: RunState, turn: TurnRecord, show: T3ThreadShow): void {
    if (!turn.t3RunId) return;
    const later = turnRunIds(show, turn.t3RunId).slice(1);
    if (later.join('\n') === turn.continuedRunIds.join('\n')) return;
    turn.continuedRunIds = later;
    save(state);
  }

  function handleOf(state: RunState, turn: TurnRecord): RunHandle {
    return {
      hostId,
      runId: state.runId,
      threadId: state.threadId,
      threadLink: state.threadLink,
      turn: { ordinal: turn.ordinal, t3RunId: turn.t3RunId, requestedAt: turn.requestedAt },
    };
  }

  async function health(id: HostId): Promise<HostHealth> {
    onHost(id);
    const checkedAt = now().toISOString();
    let t3Version: string | null = null;
    try {
      t3Version = await cli.version(healthTimeoutMs);
      // The runner home is a project of its own; `thread list` without --project would use the current folder.
      let threads = await cli.listThreads(root.home, healthTimeoutMs);
      if (threads === null) {
        await cli.addProject(root.home, RUNNER_HOME_TITLE);
        threads = await cli.listThreads(root.home, healthTimeoutMs);
      }
      if (threads === null) {
        return {
          hostId,
          ok: false,
          t3Version,
          checkedAt,
          problem: `T3 did not register the runner home ${root.home} as a project. Add it in T3 Code, then retry.`,
        };
      }
      return { hostId, ok: true, t3Version, checkedAt, problem: null };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        hostId,
        ok: false,
        t3Version,
        checkedAt,
        problem: `${message} No job is claimed until T3 answers.`,
      };
    }
  }

  /** `thread show`, or null once T3 is healthy and keeps saying the thread is gone. */
  async function showOrGone(threadId: string): Promise<T3ThreadShow | null> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await cli.showThread(threadId);
      } catch (err) {
        if (!(err instanceof ThreadGoneError)) throw err;
        const h = await health(hostId);
        if (!h.ok) {
          throw new T3NotReadyError(
            `T3 says thread ${threadId} is gone, but T3 itself is not healthy (${h.problem ?? 'no answer'}); ` +
              'trying again later instead of failing the run.',
          );
        }
        if (attempt >= backoff.length) return null;
        await sleep(backoff[attempt]!);
      }
    }
  }

  async function interruptOrNote(
    state: RunState,
    turn: TurnRecord,
    show: T3ThreadShow,
  ): Promise<boolean> {
    if (!mcp) {
      turn.endReason = `${turn.endReason}; ${noMcp}: stop the thread in the T3 UI, it may still be spending limit`;
      return false;
    }
    try {
      await mcp.interrupt(state.threadId!, `ArtSCII: ${turn.endReason}`);
      turn.interruptRequestedAt = now().toISOString();
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      turn.endReason =
        `${turn.endReason}; the interrupt through /mcp failed (${message}): stop the thread in the T3 UI` +
        (show.thread.link ? ` (${show.thread.link})` : '');
      return false;
    }
  }

  function ended(turn: TurnRecord, t3Status: string): TurnStatus {
    return turn.end === 'needs-approval'
      ? { state: 'needs-approval', t3Status, error: turn.endReason }
      : { state: 'failed', t3Status, error: `abandoned: ${turn.endReason ?? 'past its timeout'}` };
  }

  async function endTurn(
    state: RunState,
    turn: TurnRecord,
    show: T3ThreadShow,
    end: 'abandoned' | 'needs-approval',
    reason: string,
  ): Promise<TurnStatus> {
    turn.end = end;
    turn.endReason = reason;
    const interrupted = await interruptOrNote(state, turn, show);
    save(state);
    // After an interrupt, keep polling until T3 clears activeRunId; collection must not race the agent.
    return interrupted
      ? { state: 'running', t3Status: show.thread.status, error: null }
      : ended(turn, show.thread.status);
  }

  async function organize(threadId: string, action: OrganizeAction): Promise<void> {
    if (!mcp) throw new Error(noMcp);
    await mcp.organize(threadId, action);
  }

  /** Archive, else settle, else pending with both reasons. */
  async function archiveThread(threadId: string): Promise<ArchiveOutcome> {
    if (!mcp) return { state: 'pending', detail: noMcp };
    try {
      await organize(threadId, 'archive');
      return { state: 'archived', detail: null };
    } catch (archiveErr) {
      const first = archiveErr instanceof Error ? archiveErr.message : String(archiveErr);
      try {
        await organize(threadId, 'settle');
        return {
          state: 'settled',
          detail: `archiving failed (${first}), so the thread was settled`,
        };
      } catch (settleErr) {
        const second = settleErr instanceof Error ? settleErr.message : String(settleErr);
        return {
          state: 'pending',
          detail: `archiving failed (${first}) and settling failed (${second})`,
        };
      }
    }
  }

  /** What a poll of a turn that T3 answered for means: still running, done, failed, or ended by the runner. */
  async function decide(
    state: RunState,
    turn: TurnRecord,
    show: T3ThreadShow,
  ): Promise<TurnStatus> {
    const t = show.thread;
    if (t.activeRunId === null) {
      if (turn.end) return ended(turn, t.status);
      // No run active, but T3 waits on a background task and starts a run itself once it ends. The turn goes
      // on under its timeout, which interrupts and abandons it as for a turn that is still running.
      if (!waitsInT3(t)) {
        if (t.status === 'completed') return { state: 'done', t3Status: t.status, error: null };
        return {
          state: 'failed',
          t3Status: t.status,
          error: `T3 ended the turn as ${t.status}${t.status === 'interrupted' ? ' (stopped in T3)' : ''}.`,
        };
      }
    }

    const nowMs = now().getTime();
    if (turn.end) {
      // Interrupted by the runner; waiting for T3 to clear activeRunId.
      const since = Date.parse(turn.interruptRequestedAt ?? turn.requestedAt);
      if (nowMs - since < interruptWaitMs)
        return { state: 'running', t3Status: t.status, error: null };
      turn.endReason = `${turn.endReason}; T3 still showed the turn running ${Math.round(interruptWaitMs / 60000)} min after the interrupt: stop the thread in the T3 UI`;
      save(state);
      return ended(turn, t.status);
    }

    if (t.pendingRequestCount > 0) {
      if (!turn.pendingSince) {
        turn.pendingSince = now().toISOString();
        save(state);
      }
      const waited = nowMs - Date.parse(turn.pendingSince);
      if (waited >= timeouts.approvalGraceMs) {
        return endTurn(
          state,
          turn,
          show,
          'needs-approval',
          `the agent waited ${Math.round(waited / 1000)} s for an approval in T3`,
        );
      }
    } else if (turn.pendingSince) {
      turn.pendingSince = null;
      save(state);
    }

    const limit =
      state.timeoutMs ?? (state.mode === 'agentic' ? timeouts.agenticMs : timeouts.oneShotMs);
    if (nowMs - Date.parse(turn.requestedAt) >= limit) {
      return endTurn(
        state,
        turn,
        show,
        'abandoned',
        `no answer within ${Math.round(limit / 60000)} min`,
      );
    }
    return { state: 'running', t3Status: t.status, error: null };
  }

  /**
   * Whether the answer of an abandoned turn is still its own after someone sent another message on the thread
   * in T3 (run 01J00000000000000000000001: "open the finished page for me", hours later, which only read the file).
   * Collect only when T3's state DB says this turn completed and every later run started after that, and nothing
   * the collection rules read in the run folder changed after the first later run started. Whatever the runner
   * cannot read for certain leaves the run as it is (`leave`), except a busy or lagging state DB (`retry`).
   */
  function laterRunVerdict(
    state: RunState,
    /** The turn's last T3 run: its first, or the last one T3 continued it with. */
    own: string,
  ):
    | { kind: 'collect'; note: string }
    | { kind: 'leave'; detail: string }
    | { kind: 'retry'; detail: string } {
    const why = 'another turn ran on the thread in T3 after the runner abandoned this one';
    const leave = (detail: string) => ({ kind: 'leave' as const, detail: `${why}; ${detail}` });
    if (!options.stateDb) {
      return leave("without T3's state DB the runner cannot tell whether it changed the answer");
    }
    const read = options.stateDb.threadRuns(state.threadId!);
    if (!read.ok) {
      const detail = `T3's state DB could not tell when it ran (${read.detail})`;
      return read.problem === 'unreadable' ? { kind: 'retry', detail } : leave(detail);
    }
    const ownRun = read.runs.find((r) => r.runId === own);
    if (!ownRun) return leave(`T3's state DB has no run ${own}`);
    if (ownRun.status !== 'completed') return leave(`T3 ended this turn as ${ownRun.status}`);
    const completedAt = ownRun.completedAt ? Date.parse(ownRun.completedAt) : NaN;
    if (Number.isNaN(completedAt))
      return leave("T3's state DB has no completion time for this turn");
    const later = read.runs.filter((r) => r.ordinal > ownRun.ordinal);
    // `thread show` already lists the later run; a state DB a moment behind gets it on the next pass.
    if (later.length === 0) {
      return { kind: 'retry', detail: "T3's state DB does not list the later turn yet" };
    }
    const starts = later.map((r) => (r.startedAt ? Date.parse(r.startedAt) : NaN));
    if (starts.some(Number.isNaN)) return leave("T3's state DB has no start time for a later turn");
    const firstStart = Math.min(...starts);
    const firstStartIso = new Date(firstStart).toISOString();
    if (firstStart < completedAt) {
      return leave(
        `a later turn started at ${firstStartIso}, before this one completed at ${ownRun.completedAt}`,
      );
    }
    if (state.mode === 'agentic') {
      // One-shot answers come from this turn's own reply only, which a later turn cannot change.
      let newest: number | null;
      try {
        newest = newestChangeMs(runFolder(root, state.runId));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return leave(`the run folder could not be read (${message})`);
      }
      if (newest === null) return leave('the run folder is gone');
      if (newest > firstStart + LATE_FILE_SLACK_MS) {
        return leave(
          `the run folder changed at ${new Date(newest).toISOString()}, after the later turn started at ` +
            `${firstStartIso}`,
        );
      }
    }
    return {
      kind: 'collect',
      note:
        `Another message was sent on this run's thread in T3 after this turn finished (its turn started at ` +
        `${firstStartIso}); ` +
        (state.mode === 'agentic'
          ? "the run folder had not changed since, so this turn's own answer was collected."
          : "this turn's own reply was collected."),
    };
  }

  /** The turn's last reply, from any of its runs (a run T3 continued it with may have the final word). */
  const lastReplyOf = (show: T3ThreadShow, t3RunId: string | null): string => {
    const replies = show.messages.filter((m) => m.role === 'assistant');
    const runs = t3RunId ? turnRunIds(show, t3RunId) : [];
    const own = replies.filter((m) => !!m.runId && runs.includes(m.runId));
    return ((own.length ? own : replies).at(-1)?.text ?? '').toString();
  };

  return {
    hostId,
    root,
    cli,

    health,

    async capabilities(id) {
      onHost(id);
      return capabilitiesFromCaches(hostId, readCaches(options.t3Home).instances);
    },

    async limits(id) {
      onHost(id);
      return limitsFromCaches(hostId, readCaches(options.t3Home).instances);
    },

    async find(job) {
      onHost(job.hostId);
      const state = loadOrCreate(job);
      if (job.threadId !== null) {
        const show = await showOrGone(job.threadId);
        if (!show) return null;
        state.threadId = job.threadId;
        state.threadLink = show.thread.link ?? job.threadLink;
        save(state);
        const last = state.turns.at(-1)?.ordinal ?? 0;
        return handleOf(state, turnOf(state, last, show));
      }

      // No thread reported yet: a runner may have died between `start` and reporting it. Look by title in the
      // run's own project. Archived threads are not listed, but a thread is reported before it can be archived.
      const threads = await cli.listThreads(runFolder(root, job.runId));
      if (threads === null) return null;
      const title = runThreadTitle(job.runId, job.prompt.slug, job.prompt.version);
      const match = threads
        .filter((t) => t.title === title)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
      if (!match) return null;
      const show = await cli.showThread(match.threadId);
      state.threadId = match.threadId;
      state.threadLink = show.thread.link ?? match.link ?? null;
      save(state);
      return handleOf(state, turnOf(state, state.turns.at(-1)?.ordinal ?? 0, show));
    },

    async start(job) {
      onHost(job.hostId);
      const folder = runFolder(root, job.runId);
      mkdirSync(folder, { recursive: true });
      const state = loadOrCreate(job);
      // A project per run: the run folder becomes the project root, which is where the agent works.
      await cli.addProject(folder, `ArtSCII run ${job.runId}`);
      const before = snapshotFolder(folder);
      const limitBefore = limitFor(job.target.providerInstanceId);
      const hostConfig = hostConfigFor(job.target.providerInstanceId);
      const requestedAt = now().toISOString();
      const started = await cli.startThread({
        provider: job.target.providerInstanceId,
        model: job.target.model,
        options: job.target.options,
        title: runThreadTitle(job.runId, job.prompt.slug, job.prompt.version),
        project: folder,
        message: job.message,
      });
      // Saved before anything else can fail, so a restart resumes this thread.
      state.threadId = started.threadId;
      state.turns = [newTurn(0, started.runId, requestedAt, before, limitBefore, hostConfig)];
      save(state);
      try {
        state.threadLink = (await cli.showThread(started.threadId)).thread.link ?? null;
        save(state);
      } catch {
        // `start` prints no link; without one the run board shows the thread id alone.
      }
      return handleOf(state, state.turns[0]!);
    },

    async followUp(h, message, ordinal): Promise<TurnHandle> {
      const state = mustLoad(h.runId);
      const next = ordinal ?? (state.turns.at(-1)?.ordinal ?? -1) + 1;
      if (state.turns.some((t) => t.ordinal >= next)) {
        // Permanent (drive.ts isPermanentLaunchError): the same job fails the same way on every claim.
        throw Object.assign(
          new Error(
            `Run ${h.runId} already has turn ${next} or a later one on this runner; the follow-up was not sent.`,
          ),
          { permanent: true },
        );
      }
      const show = await cli.showThread(state.threadId!);
      // ADR 0001: a follow-up unarchives the thread first, so it shows in T3 while it runs. T3 refuses a message
      // to an archived thread, so without /mcp the follow-up cannot go out at all.
      if (show.thread.archived) {
        if (!mcp) {
          throw Object.assign(
            new Error(
              `Thread ${state.threadId} is archived and ${noMcp}. Unarchive it in T3` +
                (show.thread.link ? ` (${show.thread.link})` : '') +
                ', then queue the follow-up again.',
            ),
            { permanent: true },
          );
        }
        await organize(state.threadId!, 'unarchive');
      }
      const before = snapshotFolder(runFolder(root, h.runId));
      const limitBefore = limitFor(state.providerInstanceId);
      const hostConfig = hostConfigFor(state.providerInstanceId);
      const requestedAt = now().toISOString();
      const sent = await cli.sendMessage(state.threadId!, message);
      const turn = newTurn(next, sent.runId, requestedAt, before, limitBefore, hostConfig);
      state.turns.push(turn);
      save(state);
      return { ordinal: turn.ordinal, t3RunId: turn.t3RunId, requestedAt };
    },

    adoptFollowUp(runId, ordinal, t3RunId, stagedSha256): TurnHandle {
      const state = mustLoad(runId);
      const known = state.turns.find((t) => t.ordinal === ordinal);
      if (known) return { ordinal, t3RunId: known.t3RunId, requestedAt: known.requestedAt };
      const before = {
        ...snapshotFolder(runFolder(root, runId)),
        [STAGED_PARENT_FILE]: stagedSha256,
      };
      // The send time is lost with the record; now is the closest the runner knows, and no limit was read. The
      // host config read now is the closest to what the turn saw.
      const turn = newTurn(
        ordinal,
        t3RunId,
        now().toISOString(),
        before,
        null,
        hostConfigFor(state.providerInstanceId),
      );
      state.turns.push(turn);
      save(state);
      return { ordinal, t3RunId, requestedAt: turn.requestedAt };
    },

    async status(h) {
      const state = mustLoad(h.runId);
      let show: T3ThreadShow;
      try {
        show = await cli.showThread(state.threadId!);
        notReadySince.delete(h.runId);
      } catch (err) {
        if (!(err instanceof T3NotReadyError)) throw err;
        const since = notReadySince.get(h.runId) ?? now().getTime();
        notReadySince.set(h.runId, since);
        if (now().getTime() - since >= notReadyGraceMs) {
          notReadySince.delete(h.runId);
          throw err;
        }
        return { state: 'running', t3Status: null, error: `T3 is not answering: ${err.message}` };
      }
      const turn = turnOf(state, h.turn.ordinal, show);
      const result = await decide(state, turn, show);
      if (result.state !== 'running') {
        noteContinuedRuns(state, turn, show);
        markSettled(state, turn);
      }
      return result;
    },

    async collect(h, t): Promise<CollectedOutput> {
      const state = mustLoad(h.runId);
      const show = await cli.showThread(state.threadId!);
      const turn = turnOf(state, t.ordinal, show);
      const folder = runFolder(root, h.runId);
      const reply = lastReplyOf(show, turn.t3RunId);
      const reportedModel = show.thread.model || null;

      let result: CollectedOutput;
      let keep: string[] = [];
      if (state.mode === 'one-shot') {
        const r = fenced(reply);
        result = r.ok
          ? { ok: true, html: r.html, extraction: 'fenced', warnings: r.warnings, reportedModel }
          : r;
      } else {
        ({ result, keep } = collectAgentic({
          folder,
          before: turn.before,
          lastReply: reply,
          reportedModel,
          fenced,
        }));
      }

      // Copied to the runner's archive at once (ADR 0001): the run folder belongs to the agent and can change.
      const archive = archiveFolder(root, h.runId, t.ordinal);
      mkdirSync(archive, { recursive: true });
      for (const rel of keep) {
        const target = path.join(archive, ...rel.split('/'));
        mkdirSync(path.dirname(target), { recursive: true });
        copyFileSync(path.join(folder, ...rel.split('/')), target);
      }
      if (result.ok && keep.length === 0)
        writeFileSync(path.join(archive, 'index.html'), result.html, 'utf8');
      return result;
    },

    async archive(h) {
      if (!h.threadId) return { state: 'pending', detail: 'the run has no thread id' };
      return archiveThread(h.threadId);
    },

    canOrganize: mcp !== null,

    async retryArchive(threadId) {
      if (!mcp) return { state: 'pending', detail: noMcp };
      let show: T3ThreadShow | null;
      try {
        // The same check as `find`: "gone" only once T3 is healthy and keeps saying so after the backoff.
        show = await showOrGone(threadId);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          state: 'pending',
          detail: `the retry could not read the thread in T3 (${message}); the next pass tries again`,
        };
      }
      if (!show) {
        return {
          state: 'settled',
          detail: `T3 reports thread ${threadId} as gone, so there was nothing to archive`,
        };
      }
      // The user or T3 archived it already; organizing an archived thread again would gain nothing.
      if (show.thread.archived) return { state: 'archived', detail: null };
      // The run ended but someone uses the thread in T3; archiving would hide a turn that is still running.
      if (show.thread.activeRunId !== null || waitsInT3(show.thread)) {
        return {
          state: 'pending',
          detail:
            'a turn is running on the thread in T3; the next pass archives it once that turn ends',
        };
      }
      return archiveThread(threadId);
    },

    async lastReply(h) {
      const state = mustLoad(h.runId);
      const show = await cli.showThread(state.threadId!);
      const turn = turnOf(state, h.turn.ordinal, show);
      const reply = lastReplyOf(show, turn.t3RunId);
      const archive = archiveFolder(root, h.runId, h.turn.ordinal);
      mkdirSync(archive, { recursive: true });
      writeFileSync(path.join(archive, 'reply.md'), reply, 'utf8');
      return { reply, reportedModel: show.thread.model || null };
    },

    lateCandidates() {
      const ids: string[] = [];
      let names: string[];
      try {
        names = readdirSync(root.state);
      } catch {
        return ids;
      }
      for (const name of names.sort()) {
        if (!name.endsWith('.json')) continue;
        let state: RunState | null;
        try {
          state = load(name.slice(0, -'.json'.length));
        } catch {
          // A state file that does not parse (or an unsafe name) is not this pass's to fix.
          continue;
        }
        if (state && lateWatchedTurn(state)) ids.push(state.runId);
      }
      return ids;
    },

    async lateCheck(runId, graceMs) {
      const state = load(runId);
      const turn = state ? lateWatchedTurn(state) : null;
      if (!state || !turn) {
        return { state: 'settled', outcome: 'ended', detail: 'not an abandoned first turn' };
      }
      const settle = (outcome: LateOutcome, detail: string): LateCheck => {
        turn.late = { at: now().toISOString(), outcome, detail };
        save(state);
        return { state: 'settled', outcome, detail };
      };
      let show: T3ThreadShow | null;
      try {
        // "Gone" only once T3 is healthy and keeps saying so, as for `find`.
        show = await showOrGone(state.threadId!);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { state: 'unknown', detail: message };
      }
      if (!show) return settle('ended', `T3 reports thread ${state.threadId} as gone`);
      const t = show.thread;
      const own = turn.t3RunId;
      // The runs T3 started itself after a background task belong to this turn, not to a later message.
      const mine = own ? turnRunIds(show, own) : [];
      const lastOwn = mine.at(-1) ?? null;
      // Someone sent another message on the thread in T3 and its turn is running: the run folder may still change,
      // so wait until it ends and decide then. No grace here: this turn ended before that one started.
      if (own && t.activeRunId && !mine.includes(t.activeRunId)) return { state: 'running' };
      // A later turn ran and ended: the answer is this turn's only if T3 says this turn's last run completed before
      // it started and nothing in the run folder changed since (laterRunVerdict).
      let note: string | null = null;
      const laterRan =
        lastOwn !== null &&
        t.activeRunId === null &&
        !!t.latestRunId &&
        !mine.includes(t.latestRunId);
      if (laterRan) {
        const verdict = laterRunVerdict(state, lastOwn);
        if (verdict.kind === 'retry') return { state: 'unknown', detail: verdict.detail };
        if (verdict.kind === 'leave') return settle('ended', verdict.detail);
        note = verdict.note;
      }
      // Waiting on a background task counts as running, here as in `status`.
      if (t.activeRunId !== null || (!laterRan && waitsInT3(t))) {
        const limit = state.mode === 'agentic' ? timeouts.agenticMs : timeouts.oneShotMs;
        // `status` settled the turn when it gave up on it; a state file without that falls back to the timeout.
        const abandonedAt = turn.settledAt
          ? Date.parse(turn.settledAt)
          : Date.parse(turn.requestedAt) + limit;
        if (now().getTime() - abandonedAt >= graceMs) {
          return settle(
            'expired',
            `still running ${Math.round(graceMs / 60000)} min after the runner abandoned it`,
          );
        }
        return { state: 'running' };
      }
      // With a later run, `t.status` is that run's; laterRunVerdict checked this turn's own status in the state DB.
      if (!laterRan && t.status !== 'completed')
        return settle('ended', `T3 ended the turn as ${t.status}`);

      // The turn really ended now, not when the runner gave up on it: wall time and the limits after follow.
      if (!turn.lateDoneAt) turn.lateDoneAt = now().toISOString();
      turn.continuedRunIds = mine.slice(1);
      const read =
        options.stateDb && lastOwn ? options.stateDb.read(state.threadId!, lastOwn) : null;
      turn.settledAt = (read?.ok ? read.metrics.completedAt : null) ?? turn.lateDoneAt;
      turn.limitAfter = limitFor(state.providerInstanceId);
      save(state);
      return { state: 'done', handle: handleOf(state, turn), note };
    },

    settleLate(runId, outcome, detail) {
      const state = load(runId);
      const turn = state ? lateWatchedTurn(state) : null;
      if (!state || !turn) return;
      turn.late = { at: now().toISOString(), outcome, detail };
      save(state);
    },

    turnEnd(runId, ordinal) {
      const turn = load(runId)?.turns.find((t) => t.ordinal === ordinal);
      return { end: turn?.end ?? null, reason: turn?.endReason ?? null };
    },

    handleFor(runId) {
      const state = load(runId);
      const turn = state?.turns.at(-1);
      if (!state?.threadId || !turn) return null;
      return handleOf(state, turn);
    },

    turnMetrics(runId, ordinal) {
      const state = load(runId);
      const turn = state?.turns.find((t) => t.ordinal === ordinal);
      if (!state || !turn) {
        return {
          wallMs: null,
          settledAt: null,
          limitBefore: null,
          limitAfter: null,
          stateDb: null,
          stateDbProblem: `the runner has no record of turn ${ordinal} of run ${runId}`,
          stateDbProblemIsNew: false,
          hostConfig: null,
        };
      }
      const wallMs = turn.settledAt
        ? Math.max(0, Date.parse(turn.settledAt) - Date.parse(turn.requestedAt))
        : null;
      let stateDb: StateDbTurnMetrics | null = null;
      let stateDbProblem: string | null = null;
      let stateDbProblemIsNew = false;
      if (!options.stateDb) stateDbProblem = 'no state DB reader on this runner';
      else if (!state.threadId || !turn.t3RunId) {
        stateDbProblem = 'the runner does not know the T3 run id of this turn';
      } else {
        // Every T3 run of the turn, the runs T3 continued it with included; one unreadable run leaves them
        // all out rather than report a part of the turn as the whole.
        const runIds = [turn.t3RunId, ...turn.continuedRunIds];
        const runs: StateDbTurnMetrics[] = [];
        for (const runId of runIds) {
          const read = options.stateDb.read(state.threadId, runId);
          if (!read.ok) {
            stateDbProblem = read.detail;
            stateDbProblemIsNew = read.fresh;
            break;
          }
          runs.push(read.metrics);
        }
        if (stateDbProblem === null) stateDb = combineRunMetrics(runs);
      }
      return {
        wallMs,
        settledAt: turn.settledAt,
        limitBefore: turn.limitBefore,
        limitAfter: turn.limitAfter,
        stateDb,
        stateDbProblem,
        stateDbProblemIsNew,
        hostConfig: turn.hostConfig,
      };
    },
  };
}
