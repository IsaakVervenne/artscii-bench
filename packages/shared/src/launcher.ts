// The one interface every model call goes through (ADR 0001), and the job queue that carries
// run jobs to whichever runner drives a host. Manual, fake and T3 adapters all implement `RunLauncher`.
import { z } from 'zod';
import { versionLabel, MODES } from './prompts.ts';
import type { CollectionFailure, Extraction, Family } from './runs.ts';

/** A host's id in the `host` table: `manual`, or a T3 host such as `notebook`. */
export type HostId = string;

/** Plan section 8.1: claim with a 2-minute lease, renew it every 30 s while the turn runs. */
export const JOB_LEASE_MS = 2 * 60 * 1000;
export const JOB_HEARTBEAT_MS = 30 * 1000;
/** A job claimed this many times without finishing fails instead of going back to the queue. */
export const JOB_MAX_ATTEMPTS = 3;

/**
 * `queued` waits for a claim; `claimed` is held by one runner under a lease; `done` and `failed` are final. An
 * expired lease puts a `claimed` job back to `queued`. The `job.status` column has no CHECK, so later units can
 * add values without rebuilding the table.
 */
export const JOB_STATUSES = ['queued', 'claimed', 'done', 'failed'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/**
 * `run` is the first turn of a run, `followup` a later one, `capture` stills of an output, `check`
 * the runtime checks of an output, `export` the GIF and MP4 clips the user asked for, `judge` the one
 * turn of an AI judge run.
 */
export const JOB_KINDS = ['run', 'capture', 'followup', 'check', 'export', 'judge'] as const;
export type JobKind = (typeof JOB_KINDS)[number];

/**
 * The kinds whose job starts a model turn on a T3 host, and so spends an account's limit. The limit gate (* apps/server/src/limits/gate.ts) holds, counts and caps exactly these; a capture or another local kind passes.
 * A kind whose payload has no `target` is placed through the target of its run (`runId`), as a follow-up job is.
 */
export const TURN_JOB_KINDS: readonly JobKind[] = ['run', 'followup', 'judge'];

/** The title a run thread gets, and what `find` looks for when a job holds no thread id (ADR 0001). */
export function runThreadTitle(runId: string, slug: string, version: number): string {
  return `ArtSCII ${runId} ${versionLabel(slug, version)}`;
}

/** What a `run` job carries in `job.payload_json`. The thread fields are filled in once a runner reports them. */
export const runJobPayloadSchema = z.strictObject({
  runId: z.string().min(1),
  hostId: z.string().min(1),
  prompt: z.strictObject({ slug: z.string().min(1), version: z.int().min(1) }),
  mode: z.enum(MODES),
  /** The composed prompt, sent as the first message. */
  message: z.string().min(1),
  target: z.strictObject({
    providerInstanceId: z.string().min(1),
    model: z.string().min(1),
    /** One `--option <id>=<value>` each (`effort` for Claude, `thought_level` for Antigravity). */
    options: z.record(z.string(), z.string()),
  }),
  /**
   * Set by the first runner that has a thread. A re-claimed job keeps it, so the next runner resumes that
   * thread instead of starting a second one and spending the limit twice (AGENTS.md forbidden pattern).
   */
  threadId: z.string().min(1).nullable(),
  threadLink: z.string().min(1).nullable(),
});
export type RunJobPayload = z.infer<typeof runJobPayloadSchema>;

/** A claimed `run` job as an adapter sees it. */
export interface RunJob extends RunJobPayload {
  jobId: string;
  /**
   * The turn's timeout when it is not the mode's default: a judge run's 10 minutes. Not part of a run
   * job's payload; set by the runner for the judge jobs it drives through the same adapter.
   */
  turnTimeoutMs?: number;
}

/** A job row as the API and a run board show it. */
export interface JobInfo {
  id: string;
  kind: string;
  status: JobStatus;
  claimedBy: string | null;
  leaseExpiresAt: string | null;
  attempts: number;
  /** For a failed job, what to check; for a queued one, why it went back to the queue. */
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

// --- RunLauncher ---

export interface HostHealth {
  hostId: HostId;
  /** The T3 server answered (`t3 thread list` within 10 s); always true for the manual host. */
  ok: boolean;
  /** `t3 --version`, so a changed nightly shows up next to a failed check. Null on the manual host. */
  t3Version: string | null;
  checkedAt: string;
  /** When not ok: what failed and what to do about it. */
  problem: string | null;
}

export const AUTH_KINDS = ['subscription', 'custom-endpoint', 'none'] as const;
export type AuthKind = (typeof AUTH_KINDS)[number];

export interface ModelCapability {
  slug: string;
  /** Derived from driver, auth kind and endpoint, never from the slug alone. */
  family: Family;
  isDefault: boolean;
}

export interface OptionCapability {
  /** `effort` on Claude, `thought_level` on Antigravity. */
  id: string;
  values: string[];
  default: string | null;
}

/**
 * One provider instance on one host, as the runner reads it from that host's T3 caches. Instance ids mean
 * different accounts on different hosts: `claudeAgent` is a Claude subscription on one host and DeepSeek on
 * another, so nothing outside this report may assume what an id means.
 */
export interface TargetCapability {
  hostId: HostId;
  providerInstanceId: string;
  /** The instance's driver, stored as the target's harness: `claudeAgent`, `antigravity`, ... */
  harness: string;
  authKind: AuthKind;
  /** Hashed on the runner from the cache's auth fields; raw emails, workspace ids and endpoints never leave the host. */
  accountKey: string | null;
  label: string;
  /** Models that can become targets. */
  models: ModelCapability[];
  /**
   * Models the instance lists but ArtSCII refuses as targets, with the reason. A custom endpoint lists Claude
   * slugs and echoes Claude names back, so only its custom slugs count.
   */
  refusedModels: { slug: string; reason: string }[];
  options: OptionCapability[];
}

export interface LimitWindow {
  /** An integer in T3's caches, so one turn often reads as 0 or 1 points. */
  usedPercent: number;
  resetsAt: string | null;
}

/** Usage windows of one account on one host, as the cache reports them. States and thresholds belong to the limit gate. */
export interface AccountLimit {
  hostId: HostId;
  accountKey: string;
  providerInstanceIds: string[];
  checkedAt: string | null;
  fiveHour: LimitWindow | null;
  week: LimitWindow | null;
  /** Why there are no windows (`unsupported` for DeepSeek, no `usageLimits` for Antigravity). */
  unavailable: string | null;
}

/** One turn of a thread: the first one from `start`, later ones from `followUp`. */
export interface TurnHandle {
  ordinal: number;
  /** T3's run id for the turn, when the adapter knows it. */
  t3RunId: string | null;
  requestedAt: string;
}

export interface RunHandle {
  hostId: HostId;
  runId: string;
  /** Null on the manual host, which has no threads. */
  threadId: string | null;
  threadLink: string | null;
  /** The thread's latest turn. */
  turn: TurnHandle;
}

/**
 * The state of a thread's latest turn. Not `TurnStatus` from `@artscii/shared/runs`, which is the stored
 * status of a `turn` row; `abandoned` is decided by the runner's timeout, not reported by the adapter.
 */
export const TURN_STATES = ['running', 'done', 'failed', 'needs-approval'] as const;
export type TurnState = (typeof TURN_STATES)[number];

export interface TurnStatus {
  state: TurnState;
  /** What T3 reported (`completed`, `interrupted`, ...); null where there is no T3. */
  t3Status: string | null;
  error: string | null;
}

/** Plan section 8.1's collection failures: the manual ones plus the agentic ones of the CLI adapter. */
export type LaunchCollectionFailure = CollectionFailure | 'misplaced-file' | 'single-file';

export type CollectedOutput =
  | {
      ok: true;
      html: string;
      extraction: Extraction;
      warnings: string[];
      /** The model the thread reports; T3 echoes the requested slug, so this is not proof. */
      reportedModel: string | null;
    }
  | { ok: false; error: LaunchCollectionFailure; detail: string };

/**
 * Plan section 3.1. There is no `cancel`: interrupting is internal to the runner's timeout and approval handling
 * (ADR 0001).
 */
export interface RunLauncher {
  /** T3 server reachable, CLI version. */
  health(host: HostId): Promise<HostHealth>;
  /** Instances, models, option ids, account keys. */
  capabilities(host: HostId): Promise<TargetCapability[]>;
  /** Usage windows per account. */
  limits(host: HostId): Promise<AccountLimit[]>;
  /** The existing thread for this run: the job's thread id if it has one, else by title. */
  find(job: RunJob): Promise<RunHandle | null>;
  /** New thread, first turn. Only after `find` returned null. */
  start(job: RunJob): Promise<RunHandle>;
  followUp(h: RunHandle, message: string): Promise<TurnHandle>;
  /** Running, done, failed, needs-approval. */
  status(h: RunHandle): Promise<TurnStatus>;
  collect(h: RunHandle, t: TurnHandle): Promise<CollectedOutput>;
}
