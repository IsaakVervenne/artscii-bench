// AI judges (ADR 0019): the judge job a runner claims, the inputs it stages through signed
// URLs, the answer a judge must give, and the API paths. A judge run scores one output. It sees an opaque piece id,
// the prompt, the rubric, stills, the contact sheet, the check metrics and the stripped source as a staged file
// marked untrusted; never the model, target, host or thread of the output, nor its id (a ULID starts with its save
// time, which tells runs apart).
import { z } from 'zod';
import { RUNNER_JOBS_PATH } from './auth.ts';
import type { RunJob } from './launcher.ts';
import { SCORE_MAX, SCORE_MIN, NOT_APPLICABLE } from './scores.ts';

/** `job.kind` of a judge run's one turn. It starts a model turn, so the limit gate counts it. */
export const JUDGE_JOB_KIND = 'judge';

/**
 * The brief versions this code can compose, with the SHA-256 of `rubrics/briefs/v<N>.md` (LF line endings). A
 * released brief is frozen like a rubric: a changed text is a new version, so `judge.brief_version` always names
 * the exact words a judge read. `judges/brief.test.ts` fails when a file no longer matches its hash.
 */
export const JUDGE_BRIEFS: Readonly<Record<number, { sha256: string }>> = {
  1: { sha256: '59cdd33c9af1394bb305d5573c51dadc7c5499463b854fd64e6e87963886703a' },
};
/** The version new judge runs use. */
export const JUDGE_BRIEF_VERSION = 1;

/**
 * Plan sections 8.1 and 9: a judge turn still running after this is interrupted (`timeouts.judgeMin`). The job
 * carries the snapshot's value, so a later settings change never shortens a turn that already runs.
 */
export const DEFAULT_JUDGE_TIMEOUT_MS = 10 * 60 * 1000;

// --- staged inputs ---

/** The source after the stripper, staged as a file the brief marks as untrusted data. */
export const SOURCE_INPUT = 'source.untrusted.txt';
/** The output's check results (id, status, value, unit), nothing about who made it. */
export const METRICS_INPUT = 'metrics.json';
export const CONTACT_SHEET_INPUT = 'contact-sheet.png';

/**
 * Every name a staged input may have. Fixed by the server, never by a request: the runner writes each into its
 * run folder under this name, so a name must not be able to leave the folder or overwrite another file.
 */
export const JUDGE_INPUT_NAME =
  /^(?:still-\d{2}s\.png|contact-sheet\.png|source\.untrusted\.txt|metrics\.json)$/;

export function isJudgeInputName(name: string): boolean {
  return JUDGE_INPUT_NAME.test(name);
}

/** A staged input as the job names it. `sha256` lets the runner refuse a file that changed on the way. */
export const judgeInputSchema = z.strictObject({
  name: z.string().regex(JUDGE_INPUT_NAME, 'not a judge input name'),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z
    .int()
    .min(0)
    .max(16 * 1024 * 1024),
});
export type JudgeInput = z.infer<typeof judgeInputSchema>;

/** A staged input with the signed URL that fetches it, valid for this job only (ADR 0019). */
export interface SignedJudgeInput extends JudgeInput {
  /** A path on the server: `/api/runner/jobs/<job-id>/inputs/<name>?exp=...&sig=...`. Holds no token. */
  url: string;
}

/** What a `judge` job carries in `job.payload_json`. */
export const judgeJobPayloadSchema = z.strictObject({
  runId: z.string().min(1),
  hostId: z.string().min(1),
  /** The judged output. The server reads its captures by it; the brief names a piece id instead. */
  outputId: z.string().min(1),
  briefVersion: z.int().min(1),
  /** The composed brief, sent as the turn's message. Never contains the output's source. */
  message: z.string().min(1),
  /** The judge's target on the judge host: placed by the limit gate like a run job's. */
  target: z.strictObject({
    providerInstanceId: z.string().min(1),
    model: z.string().min(1),
    options: z.record(z.string(), z.string()),
  }),
  /** The judge turn's timeout, from `timeouts.judgeMin` of the judge run's batch. */
  timeoutMs: z
    .int()
    .min(60_000)
    .max(24 * 60 * 60 * 1000),
  inputs: z.array(judgeInputSchema).min(1).max(20),
  /** Filled in by the first runner with a thread, as for a run job (find before start, ADR 0001). */
  threadId: z.string().min(1).nullable(),
  threadLink: z.string().min(1).nullable(),
});
export type JudgeJobPayload = z.infer<typeof judgeJobPayloadSchema>;

/** A claimed judge job as the runner gets it: the payload with a signed URL for each input. */
export interface JudgeJob extends Omit<JudgeJobPayload, 'inputs'> {
  jobId: string;
  inputs: SignedJudgeInput[];
}

/** The thread title of a judge run, what `find` looks for (no output id, model or target in it). */
export const JUDGE_THREAD_SLUG = 'judge';

/**
 * The run job a judge job drives through the same `RunLauncher` as a generate run: find the thread by its title
 * before starting one (ADR 0001), the brief as the first message, the judge's own timeout. `mode` only picks how a
 * generate run is collected, which a judge run does not use.
 */
export function judgeRunJob(
  job: Pick<
    JudgeJob,
    | 'jobId'
    | 'runId'
    | 'hostId'
    | 'briefVersion'
    | 'message'
    | 'target'
    | 'timeoutMs'
    | 'threadId'
    | 'threadLink'
  >,
): RunJob {
  return {
    jobId: job.jobId,
    runId: job.runId,
    hostId: job.hostId,
    prompt: { slug: JUDGE_THREAD_SLUG, version: job.briefVersion },
    mode: 'agentic',
    message: job.message,
    target: job.target,
    threadId: job.threadId,
    threadLink: job.threadLink,
    turnTimeoutMs: job.timeoutMs,
  };
}

export function judgeInputPath(jobId: string, name: string): string {
  return `${RUNNER_JOBS_PATH}/${encodeURIComponent(jobId)}/inputs/${encodeURIComponent(name)}`;
}

// --- the answer ---

export const REASON_MAX_LENGTH = 500;
export const JUDGE_COMMENT_MAX_LENGTH = 2000;
/** The most of a judge's last message the runner sends back; the answer block is far smaller. */
export const JUDGE_REPLY_MAX_LENGTH = 64 * 1024;

/**
 * One criterion's answer: an integer from 1 to 5 where the criterion applies to the tier, `n/a` where it does
 * not, and a short reason either way. The server checks which is which against the rubric and the tier.
 */
export const judgeCriterionAnswerSchema = z.strictObject({
  score: z.union([z.int().min(SCORE_MIN).max(SCORE_MAX), z.literal(NOT_APPLICABLE)]),
  reason: z.string().trim().min(1).max(REASON_MAX_LENGTH),
});

/**
 * The JSON object a judge answers with, in one fenced `json` block (ADR 0019). `pieceId` echoes the id the brief
 * gave, derived from the judge run's id (`judgePieceId` on the server), never the output's ULID.
 */
export const judgeAnswerSchema = z.strictObject({
  pieceId: z.string().min(1).max(100),
  criteria: z.record(z.string(), judgeCriterionAnswerSchema),
  comment: z.string().trim().max(JUDGE_COMMENT_MAX_LENGTH),
});
export type JudgeAnswer = z.infer<typeof judgeAnswerSchema>;

// --- runner wire format ---

/** Body of `POST /api/runner/jobs/:jobId/judge-answer`: the judge's last message, raw; the server parses it. */
export const judgeReplyUploadSchema = z.strictObject({
  workerId: z.string().regex(/^[A-Za-z0-9._:-]{1,100}$/),
  handle: z.strictObject({
    hostId: z.string().min(1).max(200),
    runId: z.string().min(1).max(200),
    threadId: z.string().min(1).max(200).nullable(),
    threadLink: z.string().max(2000).nullable(),
    turn: z.strictObject({
      ordinal: z.int().min(0).max(10_000),
      t3RunId: z.string().min(1).max(200).nullable(),
      requestedAt: z.string().min(1).max(40),
    }),
  }),
  reply: z.string().max(JUDGE_REPLY_MAX_LENGTH),
  reportedModel: z.string().max(200).nullable(),
});
export type JudgeReplyUpload = z.infer<typeof judgeReplyUploadSchema>;

/** What the server made of a judge's reply. `invalid` fails the judge run with `error`; the job itself is done. */
export type JudgeVerdict =
  | { stored: 'scored'; overall: number }
  | { stored: 'already' }
  | { stored: 'invalid'; error: string };

// --- UI API ---

export const JUDGE_RUNS_PATH = '/api/judges/runs';

/** Body of `POST /api/judges/runs`: one AI judge run for one output, by the panel member's place in settings. */
export const judgeRunRequestSchema = z.strictObject({
  outputId: z.string().min(1).max(64),
  /** Index into the `judge.panel` setting; the first member when left out. */
  member: z.int().min(0).max(20).optional(),
});
export type JudgeRunRequest = z.infer<typeof judgeRunRequestSchema>;

/** The route pattern of `outputJudgeRunsPath`. */
export const OUTPUT_JUDGE_RUNS_ROUTE = '/api/outputs/:outputId/judge-runs';

export function outputJudgeRunsPath(outputId: string): string {
  return `/api/outputs/${encodeURIComponent(outputId)}/judge-runs`;
}

/** One judge run of an output, as its output page could show it. Not for scoring mode: it names the judge. */
export interface JudgeRunView {
  runId: string;
  judgeLabel: string;
  briefVersion: number;
  rubricVersion: number;
  status: string;
  error: string | null;
  sameFamily: boolean;
  /** Null until the judge answered with a valid score. */
  overall: number | null;
  createdAt: string;
}
