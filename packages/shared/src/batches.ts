// Launching a batch on T3 targets and following its runs.
//
// A batch is one launch: prompt versions × targets × repeats, each a run queued as a job. The launch dialog
// asks the server for a preview first (estimate, judge panel resolution, problems), and the run board follows
// the runs over Server-Sent Events.
import { z } from 'zod';
import type { AuthKind, JobStatus, ModelCapability, OptionCapability } from './launcher.ts';
import type { AccountLimitView, RunWait, StartAnywaySet, StartedOverLimit } from './limits.ts';
import { versionSchema, slugSchema } from './prompts.ts';
import type { Family, Purpose, RunStatus } from './runs.ts';
import type { JudgeMember, SettingKey, Settings, SettingSource } from './settings.ts';

export const LAUNCH_OPTIONS_PATH = '/api/launch/options';
export const BATCHES_PATH = '/api/batches';
export const BATCH_PREVIEW_PATH = '/api/batches/preview';
export const BOARD_PATH = '/api/board';
export const BOARD_STREAM_PATH = '/api/board/stream';

/** `POST` records that the user archived the run's thread in T3 by hand, so it leaves the "archive pending" list. */
export function archivedByHandPath(runId: string): string {
  return `${BOARD_PATH}/archive-pending/${encodeURIComponent(runId)}/archived`;
}

/**
 * `POST` lets one queued run past the limit gate once, while its account is in `NO-NEW` or `STALE`. Answers
 * 201 with a `StartAnywaySet`, or 404/409 with `{ error }` saying why not and what to do.
 */
export function startAnywayPath(runId: string): string {
  return `${BOARD_PATH}/runs/${encodeURIComponent(runId)}/start-anyway`;
}

/** A batch larger than this is refused: it is almost always a slip, and each run spends limit. */
export const MAX_BATCH_RUNS = 200;
export const MAX_LAUNCH_PROMPTS = 20;
export const MAX_LAUNCH_TARGETS = 20;

// --- launch options ---

/**
 * One provider instance on a T3 host, as the launch dialog shows it. The account key the runner hashed stays on
 * the server; the dialog only needs the account's label.
 */
export interface LaunchInstance {
  providerInstanceId: string;
  harness: string;
  authKind: AuthKind;
  /** The account's label, the name judge panel members use (`Claude 1`, `Claude 2`, `Antigravity`). */
  accountLabel: string;
  /**
   * False when the account is marked "not used" in Settings → Accounts: none of its models can be a target
   * or a judge. The fake hosts' canned accounts are always usable.
   */
  accountUsable: boolean;
  models: ModelCapability[];
  refusedModels: { slug: string; reason: string }[];
  options: OptionCapability[];
  /** The account's limit state across hosts; null when no runner has reported the account yet. */
  limit: AccountLimitView | null;
}

export interface LaunchHost {
  id: string;
  /** The T3 server answered at the last check. Runs on a host that does not stay queued until it does. */
  online: boolean;
  t3Version: string | null;
  checkedAt: string | null;
  /** When offline, or when the capabilities could not be read: what failed and what to do. */
  problem: string | null;
  instances: LaunchInstance[];
}

/** `GET /api/launch/options`. */
export interface LaunchOptions {
  hosts: LaunchHost[];
  /** True when the server runs the fake launcher: nothing launched here spends limit. */
  fake: boolean;
}

// --- launch request ---

export const launchTargetSchema = z.strictObject({
  providerInstanceId: z.string().trim().min(1).max(120),
  model: z.string().trim().min(1).max(120),
  /**
   * The target's reasoning effort: a level such as `high`, or the instance's own `option=value` such as
   * `thought_level=low`. `null` is the provider's default, chosen explicitly: no option is sent. Left out, the
   * target takes the batch's `run.effort` setting.
   */
  effort: z
    .string()
    .trim()
    .min(1, 'name the effort, or send null for the provider default')
    .max(64)
    .nullable()
    .optional(),
});
export type LaunchTarget = z.infer<typeof launchTargetSchema>;

export const launchPromptSchema = z.strictObject({ slug: slugSchema, version: versionSchema });
export type LaunchPrompt = z.infer<typeof launchPromptSchema>;

/** `POST /api/batches/preview` and `POST /api/batches`. Hosts, mode, flags and repeats come from the settings. */
export const launchRequestSchema = z.strictObject({
  presetId: z.string().trim().min(1).nullable(),
  /** Batch-scoped settings the dialog changed from what the preset gives. */
  override: z.record(z.string(), z.unknown()),
  prompts: z
    .array(launchPromptSchema)
    .max(MAX_LAUNCH_PROMPTS, `pick at most ${MAX_LAUNCH_PROMPTS} prompt versions`),
  targets: z
    .array(launchTargetSchema)
    .max(MAX_LAUNCH_TARGETS, `pick at most ${MAX_LAUNCH_TARGETS} targets`),
  note: z.string().trim().max(200, 'keep the note under 200 characters').nullable().optional(),
  /**
   * Whether the judge panel scores this batch. Only then must every panel member resolve on the judge host;
   * without it the batch launches whatever the judge settings say, and its launch record keeps no panel. Absent
   * means false.
   */
  judge: z.boolean().optional(),
});
export type LaunchRequest = z.infer<typeof launchRequestSchema>;

/** Where a problem belongs in the dialog: a setting, the prompt or target list, the panel, or nowhere. */
export type LaunchField = SettingKey | 'prompts' | 'targets' | 'panel' | null;

export interface LaunchProblem {
  field: LaunchField;
  message: string;
}

/** Same shape as a problem; a warning does not stop the launch. */
export type LaunchWarning = LaunchProblem;

// --- reasoning effort ---

/** True for an on/off switch (`fastMode`), which is no reasoning effort. */
function isSwitch(option: OptionCapability): boolean {
  return (
    option.values.length === 2 && option.values.includes('true') && option.values.includes('false')
  );
}

/**
 * Codex's selects next to `reasoningEffort`: a speed tier and an access programme. Neither is a reasoning
 * effort, and treating them as one would offer `priority` or `standard` as an effort for every target.
 */
const NOT_EFFORT_IDS: ReadonlySet<string> = new Set(['serviceTier', 'cyberAccessProgram']);

/** The instance options that take a reasoning effort: every option but on/off switches and `NOT_EFFORT_IDS`. */
export function effortOptions(options: readonly OptionCapability[]): OptionCapability[] {
  return options.filter((o) => !isSwitch(o) && !NOT_EFFORT_IDS.has(o.id));
}

/** `effort: low, medium, high; thought_level: low, high`: what an instance offers, for a message. */
export function offeredEffortsText(options: readonly OptionCapability[]): string {
  return effortOptions(options)
    .map((o) => `${o.id}: ${o.values.join(', ')}`)
    .join('; ');
}

export type EffortMatch =
  | { ok: true; options: Record<string, string> }
  /** `none`: the instance takes no effort at all; `unknown`: it takes others than the one asked for. */
  | { ok: false; reason: 'none' | 'unknown' };

/**
 * Maps an effort to the instance's own option, the way a judge panel member's level maps: `high`
 * goes to the first effort option that offers it (`effort` on Claude, `thought_level` on Antigravity), and
 * `thought_level=low` names the option itself. Null, the provider's default, sends no option.
 */
export function matchEffort(
  options: readonly OptionCapability[],
  effort: string | null,
): EffortMatch {
  if (effort === null) return { ok: true, options: {} };
  const candidates = effortOptions(options);
  if (candidates.length === 0) return { ok: false, reason: 'none' };
  const at = effort.indexOf('=');
  const id = at > 0 ? effort.slice(0, at).trim() : null;
  const value = at > 0 ? effort.slice(at + 1).trim() : effort.trim();
  const option = candidates.find((o) => (id === null || o.id === id) && o.values.includes(value));
  return option ? { ok: true, options: { [option.id]: value } } : { ok: false, reason: 'unknown' };
}

/**
 * The effort a run went out with, in words: `effort high`, `provider default`, or `effort unknown` for a run
 * without a T3 call (a manual run). Results at two efforts are never pooled, so every place that shows a model's
 * results shows this next to it.
 */
export function effortText(options: Record<string, string> | null | undefined): string {
  // Undefined too: a board snapshot from an older server has no options.
  if (!options) return 'effort unknown';
  const entries = Object.entries(options);
  if (entries.length === 0) return 'provider default';
  return entries.map(([id, value]) => `${id} ${value}`).join(', ');
}

// --- judge panel ---

/** A panel member resolved to a target on the judge host. */
export interface ResolvedJudge {
  hostId: string;
  accountLabel: string;
  providerInstanceId: string;
  harness: string;
  model: string;
  family: Family;
  /** The reasoning level as the instance's own option (`effort` on Claude, `thought_level` on Antigravity). */
  options: Record<string, string>;
}

export type PanelResolution =
  | { member: JudgeMember; ok: true; judge: ResolvedJudge }
  | { member: JudgeMember; ok: false; message: string };

// --- estimate ---

export interface AccountEstimate {
  hostId: string;
  accountLabel: string;
  workerTurns: number;
  judgeRuns: number;
  /** The account's limit state now; null when no runner has reported it. */
  limit: AccountLimitView | null;
  /** Worker turns that would stay queued now because of the account's state or the UNKNOWN cap. */
  waitingTurns: number;
  /** Why they wait; null when every turn can start (one after the other within max_parallel). */
  wait: RunWait | null;
}

/**
 * Plan section 8.3: what a launch will cost before it starts. One worker turn per run (round 0). Judge runs
 * count one per output and panel member, for when the panel scores the batch (P4), and none when the batch does
 * not judge; nothing runs judges yet.
 */
export interface LaunchEstimate {
  prompts: number;
  targets: number;
  repeats: number;
  runs: number;
  workerTurns: number;
  judgeRuns: number;
  perAccount: AccountEstimate[];
}

/** The batch-scoped values the batch would run with, and where each came from. */
export type LaunchSettings = Pick<
  Settings,
  | 'run.mode'
  | 'run.webSearch'
  | 'run.subagents'
  | 'run.solidBacking'
  | 'run.repeats'
  | 'run.effort'
  | 'host.runs'
  | 'host.judges'
>;

export const LAUNCH_SETTING_KEYS = [
  'run.mode',
  'run.webSearch',
  'run.subagents',
  'run.solidBacking',
  'run.repeats',
  'run.effort',
  'host.runs',
  'host.judges',
] as const satisfies readonly (keyof LaunchSettings)[];

/** The answer to a preview, and the body of a refused launch. */
export interface LaunchPreview {
  /** True when the batch can be launched as it stands. */
  ok: boolean;
  problems: LaunchProblem[];
  /**
   * Things that do not stop a launch, such as an offline run host, with the field they belong to, so the dialog
   * shows each once, next to that field.
   */
  warnings: LaunchWarning[];
  settings: LaunchSettings | null;
  sources: Partial<Record<keyof LaunchSettings, SettingSource>>;
  estimate: LaunchEstimate;
  /**
   * How each panel member resolves on the judge host. Shown also when the batch does not judge; an unresolved
   * member is then no problem.
   */
  panel: PanelResolution[];
}

export interface LaunchCreated {
  batchId: string;
  runIds: string[];
  preview: LaunchPreview;
}

/**
 * Stored under `launch` in `batch.settings_json`, next to the settings snapshot of ADR 0009: what the batch was
 * launched on, including how each panel member resolved, so judges (P4) use the targets the dialog showed.
 */
export interface BatchLaunchRecord {
  /**
   * Format 3 added each target's `options` and `effortFrom`; the targets of a format 2 record all ran with the
   * provider's default options. Format 2 added `judge`; a format 1 record has no `judge` and always a judge
   * host: every batch then had its whole panel resolved.
   */
  format: 3;
  runHost: string;
  /** True when the panel scores this batch: `panel` then holds every member, resolved. */
  judge: boolean;
  /** The judge host the settings named; null when it was left to the launch and the batch does not judge. */
  judgeHost: string | null;
  prompts: LaunchPrompt[];
  targets: {
    targetId: string;
    providerInstanceId: string;
    model: string;
    accountLabel: string;
    /** The options sent to `t3` for every run of this target; `{}` is the provider's default effort. */
    options: Record<string, string>;
    /** Where the effort came from: the target itself in the dialog, or the batch's `run.effort` setting. */
    effortFrom: 'target' | 'batch';
  }[];
  /** Empty when the batch does not judge. */
  panel: ResolvedJudge[];
}

// --- run board ---

export interface BoardHost {
  id: string;
  name: string;
  /** Null when no runner has checked the host yet. */
  healthy: boolean | null;
  lastSeenAt: string | null;
  t3Version: string | null;
  /** What the last check said, when the server knows it. */
  problem: string | null;
}

export interface BoardJob {
  status: JobStatus;
  attempts: number;
  claimedBy: string | null;
  error: string | null;
}

/** What the board shows of a judge run: the output it judges and the score it gave. */
export interface BoardJudge {
  /** The judged output. The board is not scoring mode, so it may name it (ADR 0008 covers scoring mode only). */
  outputId: string;
  /** The overall score (0..100) once the judge answered with a valid score; null before that or on a bad answer. */
  overall: number | null;
}

export interface BoardRun {
  id: string;
  /** `generate` for a launched run, `judge` for an AI judge run (its prompt is the judged output's). */
  purpose: Purpose;
  promptLabel: string;
  targetLabel: string;
  hostId: string;
  model: string;
  family: Family;
  /**
   * The options the run was sent to `t3` with (`run.options_json`): `{}` is the provider's default effort;
   * null when the run made no T3 call and its effort is unknown.
   */
  options: Record<string, string> | null;
  /** 1 for the first run of a prompt version on a target in this batch, 2 for the second, ... */
  repeat: number;
  /**
   * The run's status, except that a run whose job failed for good shows `failed` with the job's error even when
   * no runner got far enough to change the run row.
   */
  status: RunStatus;
  error: string | null;
  threadId: string | null;
  threadLink: string | null;
  job: BoardJob | null;
  outputId: string | null;
  /** Set for a judge run only. */
  judge: BoardJudge | null;
  createdAt: string;
  /** For a queued run: why the limit gate holds it back; null when it starts as soon as a runner is free. */
  wait: RunWait | null;
  /** For a queued run: "Start anyway" pressed, waiting for the next claim. */
  startAnyway: StartAnywaySet | null;
  /** Set once a claim started the run over the limit because of "Start anyway"; it stays after the run ends. */
  startedOverLimit: StartedOverLimit | null;
  /** The first turn finished after the runner's timeout and its answer was collected afterwards. */
  finishedLate: FinishedLate | null;
}

/** A first turn the runner abandoned past its timeout whose answer the late watch collected anyway. */
export interface FinishedLate {
  collectedAt: string;
  /** The turn's own duration, from its request to its real end; null when not recorded. */
  wallMs: number | null;
}

/** "finished after the timeout (32 min)": the same words on the run board and the output page. */
export function finishedLateText(wallMs: number | null): string {
  return wallMs === null
    ? 'finished after the timeout'
    : `finished after the timeout (${Math.max(1, Math.round(wallMs / 60_000))} min)`;
}

export interface BoardBatch {
  id: string;
  createdAt: string;
  note: string | null;
  presetName: string | null;
  counts: Partial<Record<RunStatus, number>>;
  runs: BoardRun[];
}

/** A run whose T3 thread the runner could not archive (ADR 0001): the user archives it in T3 by hand. */
export interface ArchivePendingRun {
  runId: string;
  batchId: string;
  purpose: Purpose;
  promptLabel: string;
  targetLabel: string;
  hostId: string;
  status: RunStatus;
  threadId: string | null;
  threadLink: string | null;
  /** Why it was not archived: no `/mcp` sign-in on that host, or what the archive call answered. */
  detail: string | null;
}

export interface BoardSnapshot {
  generatedAt: string;
  hosts: BoardHost[];
  batches: BoardBatch[];
  /** Runs whose T3 thread the runner could not archive (`run.t3_archive = 'pending'`, ADR 0001). */
  archivePending: ArchivePendingRun[];
}

/** The SSE event that carries a whole board snapshot. */
export const BOARD_EVENT = 'board';

/** What the board says to do about a run in this state; null when nothing needs doing. */
export function runAdvice(run: Pick<BoardRun, 'status' | 'threadLink'>): string | null {
  switch (run.status) {
    case 'abandoned':
      return (
        'The turn ran past its timeout. Stop the thread in the T3 UI: unless the runner could interrupt it, it ' +
        'may still be running and spending limit. If it finishes within 2 hours, the runner collects its answer.'
      );
    case 'needs-approval':
      return (
        'The agent waited for an approval and the turn was stopped. Look at the thread in T3 to see what it ' +
        'asked for.'
      );
    default:
      return null;
  }
}
