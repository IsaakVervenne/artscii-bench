// The runner's own record of a run, one JSON file per run under <root>/state/. T3 does not keep what the runner
// needs to resume after a restart: when a turn was requested (for the timeout), since when an approval is
// pending (for the grace), whether the runner already interrupted it, and which files were in the run folder
// before the turn (so a staged parent file is not collected as the new answer).
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { hostConfigSchema, type HostConfig } from '@artscii/shared/host-config';
import { turnLimitSchema, type TurnLimit } from '@artscii/shared/metrics';
import { MODES } from '@artscii/shared/prompts';

export const TURN_ENDS = ['abandoned', 'needs-approval'] as const;

/**
 * What the late watch made of an abandoned turn, once it is settled for good: `collected` (the server stored
 * the late output), `failed` (the thread finished but no output could be collected; stored as a failed turn),
 * `ended` (T3 ended the turn some other way, or it is not a turn the watch handles), `expired` (still running when
 * the grace period ran out), `refused` (the server would not store it: the run is not abandoned any more, say).
 */
export const LATE_OUTCOMES = ['collected', 'failed', 'ended', 'expired', 'refused'] as const;
export type LateOutcome = (typeof LATE_OUTCOMES)[number];

const lateSchema = z.object({
  at: z.string(),
  outcome: z.enum(LATE_OUTCOMES),
  detail: z.string().nullable(),
});

const turnSchema = z.object({
  ordinal: z.int().min(0),
  t3RunId: z.string().nullable(),
  requestedAt: z.string(),
  /** When `pendingRequestCount` was first seen above 0 in an unbroken row of polls. */
  pendingSince: z.string().nullable(),
  /** Set when the runner decided the turn's end itself; T3's status then only says how it stopped. */
  end: z.enum(TURN_ENDS).nullable(),
  endReason: z.string().nullable(),
  interruptRequestedAt: z.string().nullable(),
  /** Path relative to the run folder (forward slashes) → SHA-256, taken just before the turn was sent. */
  before: z.record(z.string(), z.string()),
  // Defaults keep older state files readable.
  /** When `status` first saw the turn end; wall time runs from `requestedAt` to here. */
  settledAt: z.string().nullable().default(null),
  /** The account's usage windows just before the turn was sent, and when it settled. */
  limitBefore: turnLimitSchema.nullable().default(null),
  limitAfter: turnLimitSchema.nullable().default(null),
  /** The host's global agent config when the turn was sent. Null in state files written before it. */
  hostConfig: hostConfigSchema.nullable().default(null),
  /**
   * Set once the late watch is done with an abandoned turn. Null while it may still be watched, and in every
   * state file written before the late watch, which is what lets the first pass after an update look at older abandoned runs.
   */
  late: lateSchema.nullable().default(null),
  /** When the late watch first saw T3 report the abandoned turn completed. */
  lateDoneAt: z.string().nullable().default(null),
  /**
   * The runs T3 started by itself to continue this turn after a background task ended (no message of anyone's
   * started them), in order; `t3RunId` is the turn's first run. The turn's metrics cover all of them.
   */
  continuedRunIds: z.array(z.string()).default([]),
});
export type TurnRecord = z.infer<typeof turnSchema>;

const runStateSchema = z.object({
  format: z.literal(1),
  runId: z.string(),
  mode: z.enum(MODES),
  threadId: z.string().nullable(),
  threadLink: z.string().nullable(),
  /** The target's instance, so a follow-up reads the same account's limits. */
  providerInstanceId: z.string().nullable().default(null),
  /** The turn timeout when it is not the mode's default: a judge run's. Null for generate runs. */
  timeoutMs: z.int().positive().nullable().default(null),
  turns: z.array(turnSchema),
});
export type RunState = z.infer<typeof runStateSchema>;

export function readRunState(file: string): RunState | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  const parsed = runStateSchema.safeParse(JSON.parse(text));
  if (!parsed.success)
    throw new Error(`Run state ${file} is unreadable; move it aside and retry the job.`);
  return parsed.data;
}

/** Write to a temp file and rename, so a crash mid-write never leaves half a state file. */
export function writeRunState(file: string, state: RunState): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
}

export function newTurn(
  ordinal: number,
  t3RunId: string | null,
  requestedAt: string,
  before: Record<string, string>,
  limitBefore: TurnLimit | null = null,
  hostConfig: HostConfig | null = null,
): TurnRecord {
  return {
    ordinal,
    t3RunId,
    requestedAt,
    pendingSince: null,
    end: null,
    endReason: null,
    interruptRequestedAt: null,
    before,
    settledAt: null,
    limitBefore,
    limitAfter: null,
    hostConfig,
    late: null,
    lateDoneAt: null,
    continuedRunIds: [],
  };
}
