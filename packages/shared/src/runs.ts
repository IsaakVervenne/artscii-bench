// Hosts, targets, batches, runs, turns and outputs, and the manual-run API.
import { z } from 'zod';
import { MODES, type Mode } from './prompts.ts';

/** The virtual host of manual runs. A fixed id, seeded by the runs migration, so code can name it. */
export const MANUAL_HOST_ID = 'manual';

/**
 * The id prefix of the fake launcher's hosts (`fake-notebook`, ...; apps/server/src/batches/fake-runner.ts). Their
 * runs land in the same tables as real ones, so the prefix is what keeps a fake run from passing for a real one.
 */
export const FAKE_HOST_PREFIX = 'fake-';

export const HOST_KINDS = ['t3', 'manual'] as const;
export type HostKind = (typeof HOST_KINDS)[number];

/**
 * Who made the model that answered. `other` is for manual runs of models outside T3. A manual
 * target takes the family the user picks; nothing derives it from the model name.
 */
/**
 * `gpt` is OpenAI's hosted GPT models (through Codex); `gpt-oss` its open-weight ones, which other providers
 * serve, so the two stay apart.
 */
export const FAMILIES = ['claude', 'gemini', 'deepseek', 'gpt', 'gpt-oss', 'other'] as const;
export type Family = (typeof FAMILIES)[number];

export const PURPOSES = ['generate', 'judge', 'loop-review'] as const;
export type Purpose = (typeof PURPOSES)[number];

export const RUN_STATUSES = [
  'queued',
  'running',
  'done',
  'failed',
  'abandoned',
  'needs-approval',
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const TURN_KINDS = ['initial', 'followup', 'loop'] as const;
export type TurnKind = (typeof TURN_KINDS)[number];

export const TURN_STATUSES = RUN_STATUSES;
export type TurnStatus = RunStatus;

export const OUTPUT_SOURCES = ['initial', 'followup', 'loop', 'manual'] as const;
export type OutputSource = (typeof OUTPUT_SOURCES)[number];

/** How the HTML was found. The `file*` values belong to agentic runs. */
export const EXTRACTIONS = ['file', 'file-renamed', 'fenced-fallback', 'fenced', 'manual'] as const;
export type Extraction = (typeof EXTRACTIONS)[number];

/**
 * Why a turn's answer gave no output. Stored in `turn.error` and `run.error`. `truncated` is plan section
 * 8.1's; `no-html` covers an answer with neither a fenced `html` block nor a bare HTML document.
 */
export const COLLECTION_FAILURES = ['truncated', 'no-html'] as const;
export type CollectionFailure = (typeof COLLECTION_FAILURES)[number];

/** What the UI shows for a failed collection: what went wrong and what to paste instead. */
export const COLLECTION_FAILURE_MESSAGES: Record<CollectionFailure, string> = {
  truncated:
    'The answer is cut off: a code fence is not closed, or the HTML has no </html>. Ask the model to ' +
    'finish (or regenerate), then paste the whole answer, from the opening ```html to the closing ```, ' +
    'or the complete file from <!DOCTYPE html> to </html>.',
  'no-html':
    'No HTML found: the answer has no ```html block and is not an HTML document. Paste the reply that ' +
    'contains the ```html block, or upload the .html file the model wrote.',
};

export const COLLECTED_VIA = ['paste', 'upload'] as const;
export type CollectedVia = (typeof COLLECTED_VIA)[number];

// --- API ---

export const RUNS_PATH = '/api/runs';
export const MANUAL_RUNS_PATH = '/api/manual-runs';
export const OUTPUTS_PATH = '/api/outputs';

export function outputApiPath(outputId: string): string {
  return `${OUTPUTS_PATH}/${encodeURIComponent(outputId)}`;
}

/** `GET /api/runs` leaves flagged runs out; `?flagged=include` lists them too. */
export const RUNS_INCLUDE_FLAGGED_QUERY = 'flagged=include';

/** `POST` sets or clears the run's "entered by mistake" flag. */
export function runFlagApiPath(runId: string): string {
  return `${RUNS_PATH}/${encodeURIComponent(runId)}/flag`;
}

export const RUN_FLAG_REASON_MAX = 500;

/** Body of `POST /api/runs/:id/flag`: flag with an optional reason, or undo the flag. */
export const runFlagRequestSchema = z.discriminatedUnion('flagged', [
  z.strictObject({
    flagged: z.literal(true),
    reason: z.string().trim().max(RUN_FLAG_REASON_MAX).optional(),
  }),
  z.strictObject({ flagged: z.literal(false) }),
]);
export type RunFlagRequest = z.infer<typeof runFlagRequestSchema>;

/**
 * A run the user flagged as entered by mistake (a wrong paste, a wrong prompt version, a test). The run stays in
 * the database and on disk; it is left out of the default run list, the scoring queue and every statistic.
 */
export interface RunFlag {
  at: string;
  reason: string | null;
}

export interface RunFlagResponse {
  runId: string;
  flag: RunFlag | null;
}

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, 'a SHA-256 is 64 lowercase hex characters');

/** Body of `POST /api/manual-runs`: one prompt version, the flags, who answered, and the answer. */
export const manualRunRequestSchema = z.strictObject({
  slug: z.string().min(1),
  version: z.int().min(1),
  mode: z.enum(MODES),
  webAllowed: z.boolean(),
  subagentsAllowed: z.boolean(),
  /** Solid colour under the glyphs; only a preamble with that rule reads it. Left out: forbidden. */
  solidBackingAllowed: z.boolean().default(false),
  /**
   * The hash of the composed text the UI showed. The server composes again and refuses a mismatch, so a run
   * never records a prompt the user did not copy.
   */
  composedSha256: sha256Schema,
  /** Free text: what the user says produced the answer ("ChatGPT, GPT-5 Thinking"). Stored as written. */
  model: z.string().trim().min(1, 'name the model that wrote the answer').max(200),
  family: z.enum(FAMILIES),
  answer: z.string().min(1, 'paste the answer or upload the file'),
  collectedVia: z.enum(COLLECTED_VIA),
});
// The input shape, so a client may leave out the flags that have a default (solidBackingAllowed).
export type ManualRunRequest = z.input<typeof manualRunRequestSchema>;

export interface TargetInfo {
  id: string;
  hostId: string;
  hostKind: HostKind;
  /** Null for manual targets: a manual run is not tied to a known account. */
  accountId: string | null;
  providerInstanceId: string | null;
  harness: string | null;
  model: string;
  family: Family;
  label: string;
}

export interface RunSummary {
  id: string;
  batchId: string;
  createdAt: string;
  promptLabel: string;
  promptTitle: string;
  mode: Mode;
  webAllowed: boolean;
  subagentsAllowed: boolean;
  /** Null when the run's preamble has no solid-backing rule (preamble v1). */
  solidBackingAllowed: boolean | null;
  purpose: Purpose;
  status: RunStatus;
  error: string | null;
  target: TargetInfo;
  /** The run's round-0 output, when there is one. */
  outputId: string | null;
  /**
   * The output a judge run (`purpose = 'judge'`, ADR 0019) scores; null for a generate run. A judge run has no
   * output of its own and its prompt is the judged output's, so the run list tags it and links here instead.
   */
  judgedOutputId: string | null;
  /** Null unless the run was flagged as entered by mistake. */
  flag: RunFlag | null;
}

export interface OutputDetail {
  id: string;
  runId: string;
  turnId: string;
  createdAt: string;
  round: number;
  source: OutputSource;
  extraction: Extraction;
  warnings: string[];
  sha256: string;
  bytes: number;
  promptLabel: string;
  promptTitle: string;
  promptSha256: string;
  composedSha256: string;
  mode: Mode;
  webAllowed: boolean;
  subagentsAllowed: boolean;
  /** Null when the run's preamble has no solid-backing rule (preamble v1). */
  solidBackingAllowed: boolean | null;
  target: TargetInfo;
  /** The flag of the run that produced this output. */
  runFlag: RunFlag | null;
}

export type ManualRunResponse =
  | { status: 'done'; runId: string; outputId: string; warnings: string[] }
  | { status: 'failed'; runId: string; error: CollectionFailure; message: string };

/** Error body of the run and output routes: a sentence that says what to do. */
export interface ApiError {
  error: string;
}
