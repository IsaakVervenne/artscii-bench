// The server as a T3 host's runner sees it (ADR 0013). The runner loop (./loop.ts) talks only to this
// interface, and two things implement it: the server's own `createRunnerService` (apps/server/src/runner-api/
// service.ts), which writes to the database directly when the runner runs inside the server, and the HTTP client
// (./http.ts), which calls that same service through the runner routes. So both modes store a run the same way.
//
// Every call acts for one host, the one the implementation was made for (the token's, over HTTP). Nothing here
// names a host, so a runner cannot act for another one.
import type {
  AccountLimit,
  CollectedOutput,
  HostHealth,
  RunHandle,
  TargetCapability,
} from '@artscii/shared/launcher';
import type { JudgeVerdict, SignedJudgeInput } from '@artscii/shared/judges';
import type {
  LateDelivery,
  PendingArchive,
  RunnerHelloResponse,
  RunnerWork,
} from '@artscii/shared/runner';
import type { TurnMetricsReport } from '../t3cli/adapter.ts';
import type { Awaitable, JobLease } from './drive.ts';

export type TurnFailureStatus = 'failed' | 'abandoned' | 'needs-approval';

export interface JobState {
  status: string;
  error: string | null;
}

export interface RunnerServer extends JobLease {
  /** Before every claim: the host's health, as the launch dialog shows it. */
  reportHealth(health: HostHealth): Awaitable<RunnerHelloResponse>;
  /** Seeds accounts and targets. */
  reportCapabilities(
    capabilities: TargetCapability[],
  ): Awaitable<{ accounts: number; targets: number }>;
  /** Readings for the limit gate, whitelisted by `limitFields` before they get here. */
  reportLimits(limits: AccountLimit[]): Awaitable<void>;
  /**
   * The oldest run job of this host the limit gate admits, else the oldest follow-up, else the oldest judge job,
   * else null after waiting up to `waitMs`. A job this worker already holds comes back first, so a claim answer
   * lost on the way is not a lost attempt. A run or judge job's run is marked running.
   */
  claim(workerId: string, waitMs: number): Awaitable<RunnerWork | null>;
  /** Where the job stands now; a release on its last attempt fails it. */
  jobState(jobId: string): Awaitable<JobState | null>;
  /** Stores a run's first turn: turn, output row and files, run status. Idempotent per run and turn. */
  deliverRun(
    jobId: string,
    workerId: string,
    handle: RunHandle,
    collected: CollectedOutput,
  ): Awaitable<'delivered' | 'already'>;
  /** Stores a first turn that ended without an answer, after its job failed or gave up. */
  recordRunFailure(
    jobId: string,
    handle: RunHandle | null,
    status: TurnFailureStatus,
    error: string,
  ): Awaitable<void>;
  /** Stores a follow-up's turn and output. */
  deliverFollowUp(
    jobId: string,
    workerId: string,
    handle: RunHandle,
    collected: CollectedOutput,
  ): Awaitable<void>;
  /** Stores a follow-up turn that went out and ended without an answer; false when that turn is stored already. */
  recordFollowUpFailure(
    jobId: string,
    handle: RunHandle,
    status: TurnFailureStatus,
    error: string,
  ): Awaitable<{ stored: boolean }>;
  /**
   * One input of a judge job (ADR 0019), through the signed URL the claim handed out. Refused unless the
   * job is this host's and the URL is that job's, for that input.
   */
  fetchJudgeInput(jobId: string, input: SignedJudgeInput): Awaitable<Uint8Array>;
  /**
   * The judge's last message, raw: the server parses it, stores the score or fails the judge run with what was
   * wrong. Idempotent per judge run.
   */
  deliverJudge(
    jobId: string,
    workerId: string,
    handle: RunHandle,
    reply: string,
    reportedModel: string | null,
  ): Awaitable<JudgeVerdict>;
  /** A judge turn that ended without a reply, after its job failed or gave up. */
  recordJudgeFailure(
    jobId: string,
    handle: RunHandle | null,
    status: TurnFailureStatus,
    error: string,
  ): Awaitable<void>;
  /** Turn metrics of the job's turn, once its turn row exists. */
  recordMetrics(
    jobId: string,
    report: TurnMetricsReport,
  ): Awaitable<{ stored: boolean; subagentsWhileOff: boolean }>;
  /** Where the job's run thread stands in the T3 sidebar after archiving. */
  setArchive(jobId: string, state: string, detail: string | null): Awaitable<void>;
  /** This host's run threads left "archive pending" with no open job, oldest first. */
  archivePending(): Awaitable<PendingArchive[]>;
  /** Stores a retry's outcome, unless a follow-up or the user's "archived by hand" got there first. */
  settleArchive(runId: string, state: string, detail: string | null): Awaitable<void>;
  /**
   * Stores the answer of a run's first turn that finished after the runner abandoned it, and its metrics.
   * There is no job to hold: the server checks that the handle's run is a run of this host, still abandoned on that
   * thread. Idempotent; `refused` is for good, while a thrown error is worth another try.
   */
  deliverLate(
    handle: RunHandle,
    collected: CollectedOutput,
    metrics: TurnMetricsReport | null,
  ): Awaitable<LateDelivery>;
}
