// The wire format between a standalone artscii-runner and the server (ADR 0013). The paths and the token
// rules are ADR 0012's (`@artscii/shared/auth`); these are the bodies. The server parses every body a runner
// sends with these strict schemas, so a field outside them is refused instead of stored: the runner sends a
// fixed list of fields, and a T3 cache file can never ride along.
import { z } from 'zod';
import { followUpJobPayloadSchema, type FollowUpJob } from './followups.ts';
import { hostConfigSchema } from './host-config.ts';
import type { JudgeJob } from './judges.ts';
import { AUTH_KINDS, type RunJob } from './launcher.ts';
import { toolCountsSchema, turnLimitSchema, turnTokensSchema } from './metrics.ts';
import { COLLECTION_FAILURES, EXTRACTIONS, FAMILIES } from './runs.ts';

/** The longest a claim waits for a job before it answers `{ work: null }`. */
export const RUNNER_CLAIM_MAX_WAIT_MS = 30_000;
/** What the standalone runner asks for: under the 60 s idle timeout of most proxies, with room to spare. */
export const RUNNER_CLAIM_WAIT_MS = 25_000;

const text = (max: number) => z.string().max(max);
const id = z.string().min(1).max(200);
const iso = z.string().min(1).max(40);

export const workerIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9._:-]{1,100}$/, '1-100 letters, digits or ._:-');

export const runnerHelloSchema = z.strictObject({
  t3Version: text(100).nullable(),
  healthy: z.boolean(),
  /** What failed when not healthy, as the launch dialog shows it. */
  problem: text(2000).nullable().optional(),
});
export type RunnerHello = z.infer<typeof runnerHelloSchema>;

export interface RunnerHelloResponse {
  hostId: string;
  /** True when the server holds no capabilities of this host, after a restart say: send them now. */
  wantCapabilities: boolean;
}

const sha = z.string().regex(/^[0-9a-f]{64}$/);

const modelCapabilitySchema = z.strictObject({
  slug: id,
  family: z.enum(FAMILIES),
  isDefault: z.boolean(),
});

/** `TargetCapability`. The server replaces `hostId` with the token's host. */
export const capabilitySchema = z.strictObject({
  hostId: id,
  providerInstanceId: id,
  harness: id,
  authKind: z.enum(AUTH_KINDS),
  accountKey: sha.nullable(),
  label: text(200),
  models: z.array(modelCapabilitySchema).max(200),
  refusedModels: z.array(z.strictObject({ slug: id, reason: text(500) })).max(200),
  options: z
    .array(
      z.strictObject({
        id: id,
        values: z.array(text(100)).max(50),
        default: text(100).nullable(),
      }),
    )
    .max(50),
});
export const capabilitiesReportSchema = z.strictObject({
  capabilities: z.array(capabilitySchema).max(100),
});

const limitWindowSchema = z.strictObject({ usedPercent: z.number(), resetsAt: iso.nullable() });
export const accountLimitSchema = z.strictObject({
  hostId: id,
  accountKey: sha,
  providerInstanceIds: z.array(id).max(50),
  checkedAt: iso.nullable(),
  fiveHour: limitWindowSchema.nullable(),
  week: limitWindowSchema.nullable(),
  unavailable: text(500).nullable(),
});
export const limitsReportSchema = z.strictObject({ limits: z.array(accountLimitSchema).max(100) });

export const runnerClaimSchema = z.strictObject({
  workerId: workerIdSchema,
  /** How long to wait for a job; 0 answers at once. Capped at RUNNER_CLAIM_MAX_WAIT_MS. */
  waitMs: z.int().min(0).max(RUNNER_CLAIM_MAX_WAIT_MS).optional(),
});

/** A follow-up's parent output, which the runner puts back in the run folder. */
export interface FollowUpParent {
  html: string;
  sha256: string;
}

/** What one claim hands a runner: the first turn of a run, a follow-up on its thread, or a judge run. */
export type RunnerWork =
  | { kind: 'run'; job: RunJob }
  /** `parent` is null when the parent's file is gone from DATA_DIR; the runner then fails the job. */
  | { kind: 'followup'; job: FollowUpJob; parent: FollowUpParent | null }
  /** Its inputs carry signed URLs for this job only (ADR 0019). */
  | { kind: 'judge'; job: JudgeJob };

export interface RunnerClaimResponse {
  work: RunnerWork | null;
}

export { followUpJobPayloadSchema };

export const turnHandleSchema = z.strictObject({
  ordinal: z.int().min(0).max(10_000),
  t3RunId: id.nullable(),
  requestedAt: iso,
});

/** `RunHandle`. Its `hostId` and `runId` must match the job's; the server checks both. */
export const runHandleSchema = z.strictObject({
  hostId: id,
  runId: id,
  threadId: id.nullable(),
  threadLink: text(2000).nullable(),
  turn: turnHandleSchema,
});

export const threadReportSchema = z.strictObject({
  workerId: workerIdSchema,
  threadId: id,
  threadLink: text(2000).nullable(),
});

/** The server's own size cap (OUTPUT_MAX_BYTES) applies after parsing; this only bounds the string. */
export const collectedOutputSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    html: z.string(),
    extraction: z.enum(EXTRACTIONS),
    warnings: z.array(text(500)).max(50),
    reportedModel: text(200).nullable(),
  }),
  z.strictObject({
    ok: z.literal(false),
    error: z.enum([...COLLECTION_FAILURES, 'misplaced-file', 'single-file']),
    detail: text(4000),
  }),
]);

export const outputUploadSchema = z.strictObject({
  workerId: workerIdSchema,
  handle: runHandleSchema,
  collected: collectedOutputSchema,
});

export const FAILURE_STATUSES = ['failed', 'abandoned', 'needs-approval'] as const;

/** A turn that ended without an answer, stored after the job failed or gave up. */
export const turnFailureSchema = z.strictObject({
  handle: runHandleSchema.nullable(),
  status: z.enum(FAILURE_STATUSES),
  error: text(4000),
});

export const stateDbMetricsSchema = z.strictObject({
  status: text(100),
  requestedAt: iso,
  startedAt: iso.nullable(),
  completedAt: iso.nullable(),
  tokens: turnTokensSchema.nullable(),
  toolCounts: toolCountsSchema,
  webUsed: z.boolean(),
  subagentsUsed: z.boolean(),
  reportedModel: text(200).nullable(),
  /**
   * The model options T3 recorded for the run. Optional so an older runner still reports; the
   * server stores a missing value as unknown.
   */
  reportedOptions: z
    .record(text(100), text(200))
    .refine((o) => Object.keys(o).length <= 20, 'at most 20 options')
    .nullable()
    .optional(),
});

/** `TurnMetricsReport` (runner/src/t3cli/adapter.ts) without the runner-only logging flag. */
export const turnMetricsSchema = z.strictObject({
  wallMs: z.number().min(0).nullable(),
  settledAt: iso.nullable(),
  limitBefore: turnLimitSchema.nullable(),
  limitAfter: turnLimitSchema.nullable(),
  stateDb: stateDbMetricsSchema.nullable(),
  stateDbProblem: text(2000).nullable(),
  /**
   * The host's global agent config when the turn was sent (ADR 0026): names and hashes only. Optional, so a
   * runner from before it still reports its metrics.
   */
  hostConfig: hostConfigSchema.nullable().optional(),
});

/**
 * The answer of a run's first turn that T3 completed after the runner had abandoned it past its timeout, with
 * the turn's metrics as they stand now (wall time to the real end, the limits after it). There is no job any more,
 * so no worker id: the server checks that the run is the token host's and still abandoned on that thread.
 */
export const lateOutputUploadSchema = z.strictObject({
  handle: runHandleSchema,
  collected: collectedOutputSchema,
  metrics: turnMetricsSchema.nullable(),
});

/** What a late delivery did. `refused` is for good (the run is no longer abandoned, say): the watch stops. */
export type LateDelivery = { stored: 'delivered' | 'already' } | { refused: string };

/**
 * The 404 of a late delivery for a run that is not this host's (or does not exist). The runner tells it apart from
 * a 404 of a server that does not know the route yet, which it retries instead of giving the run up.
 */
export const LATE_NOT_THIS_HOSTS_RUN = 'No abandoned run with this id for this runner host.';

export const ARCHIVE_STATES = ['archived', 'settled', 'pending'] as const;
export const archiveReportSchema = z.strictObject({
  state: z.enum(ARCHIVE_STATES),
  detail: text(2000).nullable(),
});

export const leaseBodySchema = z.strictObject({ workerId: workerIdSchema });
export const failBodySchema = z.strictObject({ workerId: workerIdSchema, error: text(4000) });
export const releaseBodySchema = z.strictObject({ workerId: workerIdSchema, reason: text(4000) });

/** A run thread left "archive pending" on this host, for the runner's retry pass. */
export interface PendingArchive {
  runId: string;
  threadId: string;
}
