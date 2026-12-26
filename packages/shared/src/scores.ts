// Rubric versions, judges, scores and the blind scoring API (ADR 0006).
import { z } from 'zod';
import { TIERS, type Tier } from './prompts.ts';

export const SCORE_MIN = 1;
export const SCORE_MAX = 5;
export const NOT_APPLICABLE = 'n/a';

/** The anchors every criterion writes out; 2 and 4 sit between them. */
export const ANCHOR_POINTS = [1, 3, 5] as const;

export const JUDGE_KINDS = ['human', 'ai', 'panel'] as const;
export type JudgeKind = (typeof JUDGE_KINDS)[number];

/**
 * The user, the one human judge. A fixed id seeded by the scores migration, so code can name it. The human judge is
 * not tied to a rubric version: each score names the version it used.
 */
export const HUMAN_JUDGE_ID = 'human';

// --- rubrics/v<N>.yaml ---

const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const rubricCriterionSchema = z.strictObject({
  id: z.string().regex(ID, 'use lowercase letters, digits and single hyphens, e.g. glyph-craft'),
  name: z.string().trim().min(1),
  weight: z.number().positive(),
  tiers: z
    .array(z.enum(TIERS))
    .min(1)
    .refine((t) => new Set(t).size === t.length, 'a tier is listed twice'),
  anchors: z.strictObject({
    1: z.string().trim().min(1),
    3: z.string().trim().min(1),
    5: z.string().trim().min(1),
  }),
});
export type RubricCriterion = z.infer<typeof rubricCriterionSchema>;

/** A rubric version file, parsed. Strict, so a typo in a key fails instead of vanishing. */
export const rubricSchema = z
  .strictObject({
    version: z.int().min(1),
    title: z.string().trim().min(1),
    criteria: z.array(rubricCriterionSchema).min(1),
  })
  .refine((r) => new Set(r.criteria.map((c) => c.id)).size === r.criteria.length, {
    message: 'two criteria have the same id',
    path: ['criteria'],
  })
  .refine((r) => TIERS.every((tier) => r.criteria.some((c) => c.tiers.includes(tier))), {
    message: `every tier (${TIERS.join(', ')}) needs at least one criterion, or its overall score is undefined`,
    path: ['criteria'],
  });
export type Rubric = z.infer<typeof rubricSchema>;

// --- rubrics/lock.json: the prompts lock format of ADR 0003 and 0004, one entry per rubric version ---

const RUBRIC_LOCK_KEY = /^v([1-9]\d*)$/;

export const rubricLockEntrySchema = z.strictObject({
  sha256: z.string().regex(/^[0-9a-f]{64}$/, 'a SHA-256 is 64 lowercase hex characters'),
  releasedAt: z.iso.datetime(),
});
export type RubricLockEntry = z.infer<typeof rubricLockEntrySchema>;

export const rubricLockFileSchema = z.strictObject({
  format: z.literal(1),
  rubrics: z.record(
    z.string().regex(RUBRIC_LOCK_KEY, 'rubric keys look like v<N>'),
    rubricLockEntrySchema,
  ),
});
export type RubricLockFile = z.infer<typeof rubricLockFileSchema>;

/** `v1`: the rubric's key in `rubrics/lock.json`, its file name without `.yaml`, and its name in the UI. */
export function rubricLabel(version: number): string {
  return `v${version}`;
}

export function parseRubricLabel(label: string): number | undefined {
  const match = RUBRIC_LOCK_KEY.exec(label);
  return match ? Number(match[1]) : undefined;
}

// --- criterion values and the overall score ---

export type CriterionValue = number | typeof NOT_APPLICABLE;
/** Criterion id -> value, for every criterion of the rubric. What `score.criteria_json` holds. */
export type CriteriaValues = Record<string, CriterionValue>;

export function appliesTo(criterion: RubricCriterion, tier: Tier): boolean {
  return criterion.tiers.includes(tier);
}

/**
 * The starting values of a score form: `n/a` where the criterion does not apply to the tier, `null` (not
 * picked yet) where it does.
 */
export function defaultCriteria(rubric: Rubric, tier: Tier): Record<string, CriterionValue | null> {
  return Object.fromEntries(
    rubric.criteria.map((c) => [c.id, appliesTo(c, tier) ? null : NOT_APPLICABLE]),
  );
}

/**
 * What a stored score must look like: every criterion of the rubric present, a whole number from 1 to 5 for
 * each criterion that applies to the tier, `n/a` for each that does not. An applicable criterion left `n/a`
 * would drop out of the mean and make two outputs' overall scores measure different things.
 * Returns one sentence per problem; empty when the values can be stored.
 */
export function checkCriteria(
  rubric: Rubric,
  tier: Tier,
  values: Readonly<Record<string, unknown>>,
): string[] {
  const problems: string[] = [];
  const known = new Set(rubric.criteria.map((c) => c.id));
  for (const id of Object.keys(values)) {
    if (!known.has(id)) problems.push(`"${id}" is not a criterion of rubric v${rubric.version}.`);
  }
  for (const c of rubric.criteria) {
    const value = values[c.id];
    if (appliesTo(c, tier)) {
      if (
        !Number.isInteger(value) ||
        (value as number) < SCORE_MIN ||
        (value as number) > SCORE_MAX
      ) {
        problems.push(
          `${c.name} applies to ${tier} pieces: pick a score from ${SCORE_MIN} to ${SCORE_MAX}.`,
        );
      }
    } else if (value !== NOT_APPLICABLE) {
      problems.push(`${c.name} does not apply to ${tier} pieces and must be ${NOT_APPLICABLE}.`);
    }
  }
  return problems;
}

/**
 * The overall score: the weighted mean of the criteria that apply to the tier, mapped to 0 to
 * 100 (1 -> 0, 5 -> 100). Criteria that do not apply, and applicable ones without a number, are left out.
 * Null when no applicable criterion has a number.
 */
export function overallScore(
  rubric: Rubric,
  tier: Tier,
  values: Readonly<Record<string, CriterionValue | null | undefined>>,
): number | null {
  let weighted = 0;
  let weights = 0;
  for (const c of rubric.criteria) {
    const value = values[c.id];
    if (!appliesTo(c, tier) || typeof value !== 'number') continue;
    weighted += value * c.weight;
    weights += c.weight;
  }
  if (weights === 0) return null;
  return ((weighted / weights - SCORE_MIN) / (SCORE_MAX - SCORE_MIN)) * 100;
}

// --- blind scoring sessions (ADR 0008) ---

/**
 * A session seed: the scoring page keeps it in its URL. It picks the order and the handles of a session, but
 * it is not a secret: without the server's key it predicts neither.
 */
export const SEED_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

// --- API ---

export const RUBRICS_PATH = '/api/rubrics';
export const SCORING_QUEUE_PATH = '/api/scoring/queue';
export const HUMAN_SCORES_PATH = '/api/scores/human';

export function humanScorePath(outputId: string): string {
  return `${HUMAN_SCORES_PATH}/${encodeURIComponent(outputId)}`;
}

/** Scoring mode saves through a handle, never an output id (ADR 0008). */
export const SCORING_SCORES_PATH = '/api/scoring/scores';
export const SCORING_RENDER_URL_PATH = '/api/scoring/render-url';

export function scoringScorePath(handle: string): string {
  return `${SCORING_SCORES_PATH}/${encodeURIComponent(handle)}`;
}

/** Mints a render URL for a handle of the session `seed`. A GET: minting changes no state. */
export function scoringRenderUrlPath(handle: string, seed: string): string {
  return `${SCORING_RENDER_URL_PATH}/${encodeURIComponent(handle)}?seed=${encodeURIComponent(seed)}`;
}

export interface RubricView extends Rubric {
  label: string;
  sha256: string;
  releasedAt: string;
}

export interface HumanScore {
  rubricVersion: number;
  criteria: CriteriaValues;
  overall: number;
  comment: string | null;
  blind: boolean;
  createdAt: string;
  updatedAt: string;
}

/**
 * A score as scoring mode sees it: no `createdAt` or `updatedAt`. Scores given right after each run (on a
 * later non-blind page) would carry the run order in their times.
 */
export type BlindScore = Omit<HumanScore, 'createdAt' | 'updatedAt'>;

export function blindScore(score: HumanScore): BlindScore {
  return {
    rubricVersion: score.rubricVersion,
    criteria: score.criteria,
    overall: score.overall,
    comment: score.comment,
    blind: score.blind,
  };
}

/**
 * One output in blind scoring mode. Deliberately nothing about the model, target, host, thread, run order
 * or time, and no output id: `handle` stands in for it, valid only with the session's seed (ADR 0008).
 */
export interface ScoringItem {
  handle: string;
  promptLabel: string;
  promptTitle: string;
  slug: string;
  version: number;
  tier: Tier;
  /** The user's score with the queue's rubric version, when this output is scored already. */
  score: BlindScore | null;
}

export interface ScoringQueue {
  rubricVersion: number;
  seed: string;
  items: ScoringItem[];
}

const seedSchema = z.string().regex(SEED_PATTERN, 'a seed is 1 to 64 letters, digits, - or _');

export const scoringQueueQuerySchema = z.strictObject({
  rubric: z.coerce.number().int().min(1),
  seed: seedSchema,
});

export const COMMENT_MAX_LENGTH = 4000;

const criterionValueSchema = z.union([
  z.int().min(SCORE_MIN).max(SCORE_MAX),
  z.literal(NOT_APPLICABLE),
]);

/** Body of `PUT /api/scoring/scores/:handle`. Always stored as a blind score. */
export const scoringScoreRequestSchema = z.strictObject({
  seed: seedSchema,
  rubricVersion: z.int().min(1),
  criteria: z.record(z.string(), criterionValueSchema),
  comment: z
    .string()
    .max(COMMENT_MAX_LENGTH, `keep the comment under ${COMMENT_MAX_LENGTH} characters`)
    .nullable(),
});
export type ScoringScoreRequest = z.infer<typeof scoringScoreRequestSchema>;

/** Body of `PUT /api/scores/human/:outputId`. The server checks the values against the rubric and the tier. */
export const humanScoreRequestSchema = z.strictObject({
  rubricVersion: z.int().min(1),
  criteria: z.record(z.string(), criterionValueSchema),
  comment: z
    .string()
    .max(COMMENT_MAX_LENGTH, `keep the comment under ${COMMENT_MAX_LENGTH} characters`)
    .nullable(),
  /** True when scored in blind scoring mode. */
  blind: z.boolean(),
});
export type HumanScoreRequest = z.infer<typeof humanScoreRequestSchema>;
