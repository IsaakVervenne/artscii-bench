// Automated checks (ADR 0014): every check has an id, a version and a place it runs.
// Static checks run in the server on the stored HTML; runtime checks run in the capture worker, with the network
// blocked, as a `check` job of their own. Results are rows of `check_result` that are never updated: a re-run
// adds rows, so an old result keeps the version that made it.
import { z } from 'zod';
import { CHECK_IDS, type CheckId, type PromptChecks, type Tier } from './prompts.ts';

export { CHECK_IDS, type CheckId } from './prompts.ts';

export const CHECK_STATUSES = ['pass', 'warn', 'fail', 'n/a'] as const;
export type CheckStatus = (typeof CHECK_STATUSES)[number];

/** Where a check runs: `static` in the server on the file, `runtime` in the capture worker's browser. */
export type CheckPlace = 'static' | 'runtime';

export interface CheckDefinition {
  id: CheckId;
  /**
   * Bump it whenever the check can give another status or value for the same output: a new threshold, a changed
   * measurement, a fixed bug. Old rows keep their version; a re-run adds rows with the new one (ADR 0014).
   */
  version: number;
  place: CheckPlace;
  /** A hard check can `fail`; a failed hard check flags the output for the default leaderboard. */
  hard: boolean;
  /** What `value` holds, for the API and later the badges. */
  unit: string;
  /** Plan section 7's rule, as the code applies it. */
  rule: string;
}

// ---- Thresholds. A change here is a change of the check: bump its version. ----

/** `renders`: RGB standard deviation (0-255) a still needs to count as not blank. */
export const RENDERS_MIN_STDDEV = 3;
/** `animates`: share of pixels that must change between consecutive stills, on average. */
export const ANIMATES_MIN_CHANGED_SHARE = 0.002;
/** A pixel counts as changed or as content when one channel differs by more than this. */
export const PIXEL_DIFF_THRESHOLD = 16;
/** `fps`: frames per second below which the check warns. Never a fail: the capture container has no GPU. */
export const FPS_WARN_BELOW = 30;
/** `glyph-medium`: share of the drawn area that is glyphs; below the first it fails, below the second it warns. */
export const GLYPH_FAIL_BELOW = 0.5;
export const GLYPH_WARN_BELOW = 0.8;
/** `colour`: hues closer together than this (in degrees, around the wheel) count as one colour family. */
export const COLOUR_MONOCHROME_SPAN_DEG = 60;
/** `responsive`: share of the viewport the piece's content must cover at each viewport. */
export const RESPONSIVE_WARN_BELOW = 0.8;
/** `memory`: JS heap growth, in MB (10^6 bytes), over the memory window above which the check warns. */
export const MEMORY_WARN_ABOVE_MB = 50;
/**
 * `interaction` (version 2, ADR 0018): the input run alternates rest windows (no input) and input windows (pointer
 * moves, then a click INTERACTION_REACT_MS before the window ends), all INTERACTION_WINDOW_MS long, with a settle
 * time from INTERACTION_SETTLES_MS between an input window and the next rest window: rest, input, settle, rest,
 * input, ..., rest, so INTERACTION_TRIALS input and INTERACTION_TRIALS + 1 rest windows. Every input window is set
 * against every rest window (a Mann-Whitney U count): it wins the pair when it changed more pixels than the rest
 * window by at least INTERACTION_MIN_EXTRA_SHARE of the viewport and INTERACTION_MIN_EXTRA_RATIO of the rest
 * window's change. For a piece that ignores the pointer the windows are alike, and it wins INTERACTION_PASS_PAIRS of
 * the 42 pairs with a probability of at most 1.75 %, INTERACTION_WARN_PAIRS with at most 5.1 %.
 */
export const INTERACTION_TRIALS = 6;
export const INTERACTION_PASS_PAIRS = 36;
export const INTERACTION_WARN_PAIRS = 33;
/** `interaction`: when the first rest window starts, in ms after the load event. */
export const INTERACTION_FIRST_MS = 1000;
export const INTERACTION_WINDOW_MS = 500;
export const INTERACTION_REACT_MS = 300;
/**
 * `interaction`: the settle time before each rest window but the first, one per trial. At least 1.6 s, so a click's
 * reaction of up to 1.8 s stays out of the next rest window. The steps are uneven on purpose: with one
 * fixed settle every trial starts 2.6 s after the last, and a piece that pulses by itself with a period near 2.6 s / k
 * (2.6, 1.3, 0.87, 0.65 s: a beating heart) meets every input window at the same phase and every rest window at
 * another, so it passed up to 4 times in 10 without reacting. Uneven steps spread those phases.
 */
export const INTERACTION_SETTLES_MS: readonly number[] = [1600, 2050, 1750, 2200, 1900, 2350];
/** `interaction`: the input run's real-time part after the load event, 19.35 s; its time budget starts from it. */
export const INTERACTION_RUN_MS =
  INTERACTION_FIRST_MS +
  INTERACTION_TRIALS * 2 * INTERACTION_WINDOW_MS +
  INTERACTION_SETTLES_MS.reduce((s, ms) => s + ms, 0) +
  INTERACTION_WINDOW_MS;
export const INTERACTION_MIN_EXTRA_SHARE = 0.005;
export const INTERACTION_MIN_EXTRA_RATIO = 0.25;
/** `interaction`: from this median rest change on, a piece changes too much by itself to see a reaction: warn, not fail. */
export const INTERACTION_SATURATED_SHARE = 0.5;
/** `media-input`: share of pixels that must change after the sample is fed. */
export const MEDIA_MIN_CHANGED_SHARE = 0.01;
/** `media-input`: correlation of the frames with the sample; below the first it fails, below the second it warns. */
export const MEDIA_FAIL_BELOW = 0.3;
export const MEDIA_WARN_BELOW = 0.5;
/**
 * `media-input`: how much the best frame after the feed must beat the piece's own frames without the file (the idle
 * run's stills and the still before the feed) against the same sample. A piece that only animates can match the
 * lopsided scene by chance (an orbiting bright blob reaches r = 0.55 against the video); without the file it matches
 * it just as well, so it fails here.
 */
export const MEDIA_MIN_GAIN = 0.2;

export const CHECKS: readonly CheckDefinition[] = [
  {
    id: 'single-file',
    // Version 2 stops reading a file whose unclosed tags or nested raw text would take minutes, and fails it.
    version: 2,
    place: 'static',
    hard: true,
    unit: 'external references',
    rule: 'fail when an attribute (src, href, srcset, poster, action, ...) or a CSS url() or @import points anywhere but data:, blob: or a fragment, or when the markup is too tangled to check',
  },
  {
    id: 'size',
    version: 1,
    place: 'static',
    hard: true,
    unit: 'KiB',
    rule: "fail when the file is larger than the prompt version's size_limit_kb (1 KB = 1024 bytes)",
  },
  {
    id: 'no-navigation',
    // Version 2 stops where `single-file` does, and warns.
    version: 2,
    place: 'static',
    hard: false,
    unit: 'findings',
    rule: 'warn on a location assignment, window.open, <meta http-equiv="refresh">, or a dns-prefetch, preconnect, prefetch or prerender link, or when the markup is too tangled to check',
  },
  {
    id: 'no-network',
    version: 1,
    place: 'runtime',
    hard: true,
    unit: 'requests',
    rule: "fail on any request beyond the document itself: stopped by the capture guard, or refused by the render origin's CSP before it left the page",
  },
  {
    id: 'no-errors',
    version: 1,
    place: 'runtime',
    hard: true,
    unit: 'errors',
    rule: 'fail on an uncaught exception or unhandled rejection in the error window, warn on console.error',
  },
  {
    id: 'renders',
    version: 1,
    place: 'runtime',
    hard: true,
    unit: 'RGB std dev',
    rule: `fail when the first and the last still are both blank (std dev below ${RENDERS_MIN_STDDEV}), warn when one is`,
  },
  {
    id: 'animates',
    version: 1,
    place: 'runtime',
    hard: true,
    unit: 'changed share',
    rule: `fail when on average less than ${ANIMATES_MIN_CHANGED_SHARE * 100} % of the pixels change between consecutive stills; n/a for the static tier`,
  },
  {
    id: 'fps',
    version: 1,
    place: 'runtime',
    hard: false,
    unit: 'fps',
    rule: `warn below ${FPS_WARN_BELOW} requestAnimationFrame callbacks per second at 1280x720; never a fail, tied to measured_on`,
  },
  {
    id: 'glyph-medium',
    version: 1,
    place: 'runtime',
    hard: true,
    unit: 'glyph share',
    rule: `fail when less than ${GLYPH_FAIL_BELOW * 100} % of the drawn subject area is glyphs, warn below ${GLYPH_WARN_BELOW * 100} % or when drawing went where the hooks cannot see`,
  },
  {
    id: 'colour',
    version: 1,
    place: 'runtime',
    hard: false,
    unit: 'degrees of hue',
    rule: `warn when every saturated pixel lies within ${COLOUR_MONOCHROME_SPAN_DEG} degrees of hue, or there are none`,
  },
  {
    id: 'responsive',
    version: 1,
    place: 'runtime',
    hard: false,
    unit: 'viewport share',
    rule: `warn when the content covers less than ${RESPONSIVE_WARN_BELOW * 100} % of 1280x720 or of 1080x1920`,
  },
  {
    id: 'interaction',
    // Version 1 compared the mean change per still gap of the input run with the idle main run's:
    // fail below 0.5 % extra changed pixels, warn below a quarter of the idle change or at 50 % idle change. One
    // idle sample could not tell a reaction from a burst of the piece's own motion (ADR 0018).
    version: 2,
    place: 'runtime',
    hard: true,
    unit: 'input-rest pairs won',
    rule: `one run of ${INTERACTION_TRIALS} trials of rest, pointer input and settle, plus a last rest; an input window wins against a rest window when it changes more pixels, by at least ${INTERACTION_MIN_EXTRA_SHARE * 100} % of the viewport and ${INTERACTION_MIN_EXTRA_RATIO * 100} % of the rest change; pass when the input windows win ${INTERACTION_PASS_PAIRS} of the ${INTERACTION_TRIALS * (INTERACTION_TRIALS + 1)} pairs, warn from ${INTERACTION_WARN_PAIRS} or when the rest windows change ${INTERACTION_SATURATED_SHARE * 100} % by themselves, fail below; n/a outside the interactive tier`,
  },
  {
    id: 'media-input',
    version: 1,
    place: 'runtime',
    hard: true,
    unit: 'correlation',
    rule: `a sample from assets/samples/ through the page's file input; fail without a file input, when under ${MEDIA_MIN_CHANGED_SHARE * 100} % of the pixels change or when the frames correlate below ${MEDIA_FAIL_BELOW} with the sample or less than ${MEDIA_MIN_GAIN} better than the piece's frames without it, warn below ${MEDIA_WARN_BELOW}; n/a outside the media tier`,
  },
  {
    id: 'memory',
    version: 1,
    place: 'runtime',
    hard: false,
    unit: 'MB',
    rule: `warn when the JS heap grows by more than ${MEMORY_WARN_ABOVE_MB} MB over 30 s, measured after a forced GC`,
  },
];

const BY_ID = new Map<CheckId, CheckDefinition>(CHECKS.map((c) => [c.id, c]));

export function checkDefinition(id: CheckId): CheckDefinition | undefined {
  return BY_ID.get(id);
}

export const STATIC_CHECK_IDS: readonly CheckId[] = CHECKS.filter((c) => c.place === 'static').map(
  (c) => c.id,
);
export const RUNTIME_CHECK_IDS: readonly CheckId[] = CHECKS.filter(
  (c) => c.place === 'runtime',
).map((c) => c.id);
export const HARD_CHECK_IDS: readonly CheckId[] = CHECKS.filter((c) => c.hard).map((c) => c.id);

/**
 * What a check does for a prompt version: `applies` (run it, its status counts) or `n/a` (store `n/a`, run
 * nothing). The version's `checks_json` decides when it names the check (`required` applies, `n/a` skips);
 * otherwise the tier does: `animates` does not apply to a static piece, `interaction` only to the interactive
 * tier and `media-input` only to the media tier.
 */
export type CheckApplicability = 'applies' | 'n/a';

export function applicability(id: CheckId, tier: Tier, checks: PromptChecks): CheckApplicability {
  const listed = checks[id];
  if (listed === 'n/a') return 'n/a';
  if (listed === 'required') return 'applies';
  if (id === 'animates') return tier === 'static' ? 'n/a' : 'applies';
  if (id === 'interaction') return tier === 'interactive' ? 'applies' : 'n/a';
  if (id === 'media-input') return tier === 'media' ? 'applies' : 'n/a';
  return 'applies';
}

// ---- The check job (runtime checks in the capture worker) ----

/** The job kind in the `job` table. */
export const CHECK_JOB_KIND = 'check';

const ms = z.int().min(0).max(120_000);
const viewportSchema = z.strictObject({
  width: z.int().min(64).max(4096),
  height: z.int().min(64).max(4096),
});

/**
 * What the worker measures, sent with each claim. Times are milliseconds after the page's load event. The
 * plan is stored in the job's payload when it is queued, so a later change never rewrites what a job asked.
 */
export const checkPlanSchema = z.strictObject({
  /** The main viewport: stills, errors, fps, glyph hooks and memory are measured here. */
  viewport: viewportSchema,
  /** The second viewport for `responsive`, opened after the main one in a fresh context. */
  portraitViewport: viewportSchema,
  /**
   * Stills for `renders` (first and last), `animates` (consecutive pairs), `colour` and `responsive`. `interaction`
   * keeps its own timeline (INTERACTION_*); `media-input` feeds the sample after the
   * first and takes the rest at the same distances from the feed.
   */
  stillTimesMs: z.array(ms).min(2).max(12),
  /** `no-errors` counts what happens from the navigation to this time. */
  errorWindowMs: ms,
  /** `fps` counts frames from `fpsStartMs` for `fpsWindowMs`, with no screenshot in between. */
  fpsStartMs: ms,
  fpsWindowMs: z.int().min(500).max(60_000),
  /** The glyph hooks record from the first script until this time, then step aside so they do not slow `fps`. */
  glyphWindowMs: z.int().min(200).max(60_000),
  /** `memory` compares the heap after a forced GC at these two times. */
  memoryStartMs: ms,
  memoryEndMs: ms,
  /** When the portrait still is taken, after that page's load event. */
  portraitAtMs: ms,
  /** Runtime checks that are `n/a` for this output's prompt version; the server stores them, the worker skips them. */
  skip: z.array(z.enum(CHECK_IDS)),
  /** The whole job; past it the worker closes the page and fails the job. */
  timeoutMs: z.int().min(1000).max(300_000),
});
export type CheckPlan = z.infer<typeof checkPlanSchema>;

/**
 * The default plan: 1280x720 like the stills and the `fps` rule, five stills one second apart, errors over
 * 10 s, fps over 5 s once the hooks are off and no screenshot runs, memory over 30 s, then 1080x1920.
 */
export const DEFAULT_CHECK_PLAN: Omit<CheckPlan, 'skip'> = {
  viewport: { width: 1280, height: 720 },
  portraitViewport: { width: 1080, height: 1920 },
  stillTimesMs: [1000, 2000, 3000, 4000, 5000],
  errorWindowMs: 10_000,
  fpsStartMs: 5500,
  fpsWindowMs: 5000,
  glyphWindowMs: 5000,
  memoryStartMs: 1000,
  memoryEndMs: 31_000,
  portraitAtMs: 2000,
  // 120 s, not 90: `interaction`'s 19.35 s run with its 29.35 s budget and `media-input`'s 19 s, both
  // stalled, need 91.35 s with the main run, the portrait and the reserve, before any page load is counted.
  timeoutMs: 120_000,
};

export const checkJobPayloadSchema = z.strictObject({
  outputId: z.string().min(1),
  plan: checkPlanSchema,
});
export type CheckJobPayload = z.infer<typeof checkJobPayloadSchema>;

export const CHECK_JOBS_PATH = '/api/check-jobs';
export const CHECK_CLAIM_PATH = `${CHECK_JOBS_PATH}/claim`;

export function checkJobApiPath(jobId: string, action: 'heartbeat' | 'complete' | 'fail'): string {
  return `${CHECK_JOBS_PATH}/${encodeURIComponent(jobId)}/${action}`;
}

/** A claimed check job as the worker gets it. */
export interface CheckJob {
  jobId: string;
  outputId: string;
  /** A signed render URL (ADR 0002): the only request the capture browser lets through. */
  renderUrl: string;
  leaseExpiresAt: string;
  attempts: number;
  heartbeatMs: number;
  plan: CheckPlan;
}

export interface CheckClaimResponse {
  job: CheckJob | null;
}

/** Details are for reading, not querying; the cap keeps a piece that logs a megabyte of errors small. */
export const MAX_DETAILS_JSON_BYTES = 16 * 1024;

export const checkResultUploadSchema = z.strictObject({
  checkId: z.enum(CHECK_IDS),
  checkerVersion: z.int().min(1),
  status: z.enum(CHECK_STATUSES),
  value: z.number().finite().nullable(),
  details: z
    .record(z.string(), z.unknown())
    .refine((d) => JSON.stringify(d).length <= MAX_DETAILS_JSON_BYTES, {
      message: `details must be at most ${MAX_DETAILS_JSON_BYTES} bytes of JSON`,
    }),
});
export type CheckResultUpload = z.infer<typeof checkResultUploadSchema>;

const measuredOnSchema = z
  .string()
  .regex(/^[A-Za-z0-9._:-]{1,100}$/, 'measuredOn is 1-100 letters, digits or ._:-');

export const checkCompleteRequestSchema = z.strictObject({
  workerId: z.string().regex(/^[A-Za-z0-9._:-]{1,100}$/),
  /** The capture host the numbers come from (`check_result.measured_on`). */
  measuredOn: measuredOnSchema,
  results: z.array(checkResultUploadSchema).min(1).max(CHECK_IDS.length),
});
export type CheckCompleteRequest = z.infer<typeof checkCompleteRequestSchema>;

// ---- Reading and re-running results ----

export function outputChecksApiPath(outputId: string): string {
  return `/api/outputs/${encodeURIComponent(outputId)}/checks`;
}

export function outputChecksRerunPath(outputId: string): string {
  return `${outputChecksApiPath(outputId)}/rerun`;
}

/** Re-runs every check whose newest result for an output is older than the check's current version. */
export const CHECKS_RERUN_STALE_PATH = '/api/checks/rerun-stale';

export interface CheckResultInfo {
  id: string;
  outputId: string;
  checkId: CheckId;
  checkerVersion: number;
  status: CheckStatus;
  value: number | null;
  /** The capture host for a runtime check; null for a static one, which runs in the server. */
  measuredOn: string | null;
  details: Record<string, unknown>;
  /** The check job that measured it; null for a static check. */
  jobId: string | null;
  createdAt: string;
  /** True when the check's current version is newer than this result's. */
  stale: boolean;
}

export interface OutputChecks {
  outputId: string;
  /** The newest result per check, in the order of CHECKS. */
  current: CheckResultInfo[];
  /** Every result, newest first, older versions included. */
  history: CheckResultInfo[];
  /** Hard checks whose newest result failed. The output stays scored; the default leaderboard leaves it out. */
  hardFailures: CheckId[];
  /** The newest check job for the output, so a client can tell "not run yet" from "failed to run". */
  job: { id: string; status: string; error: string | null } | null;
}

export interface ChecksRerunResponse {
  /** Static results written now. */
  staticResults: number;
  /** Check jobs queued for the runtime checks. */
  queuedJobs: string[];
}
