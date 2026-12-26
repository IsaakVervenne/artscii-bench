import { ulid } from 'ulid';
import { versionLabel, type Tier } from '@artscii/shared/prompts';
import {
  HUMAN_JUDGE_ID,
  rubricLabel,
  type BlindScore,
  type CriteriaValues,
  type HumanScore,
  type Rubric,
  type RubricCriterion,
  type RubricView,
  type ScoringItem,
} from '@artscii/shared/scores';
import type { Db } from '../db/database.ts';
import { countedRun, countedScore } from '../runs/counted.ts';

interface RubricRow {
  id: string;
  version: number;
  title: string;
  criteria_json: string;
  sha256: string;
  released_at: string;
}

const RUBRIC_COLUMNS = 'id, version, title, criteria_json, sha256, released_at';

function rubricView(row: RubricRow): RubricView {
  return {
    version: row.version,
    label: rubricLabel(row.version),
    title: row.title,
    criteria: JSON.parse(row.criteria_json) as RubricCriterion[],
    sha256: row.sha256,
    releasedAt: row.released_at,
  };
}

export function listRubrics(db: Db): RubricView[] {
  return db
    .prepare<[], RubricRow>(`SELECT ${RUBRIC_COLUMNS} FROM rubric ORDER BY version`)
    .all()
    .map(rubricView);
}

export function findRubric(
  db: Db,
  version: number,
): { id: string; rubric: RubricView } | undefined {
  const row = db
    .prepare<[number], RubricRow>(`SELECT ${RUBRIC_COLUMNS} FROM rubric WHERE version = ?`)
    .get(version);
  return row ? { id: row.id, rubric: rubricView(row) } : undefined;
}

// Only finished generate runs are offered: a failed run has nothing to score, and judge or loop-review runs
// produce verdicts, not pieces. Runs flagged as entered by mistake are left out through countedRun().
const SCORABLE = `r.status = 'done' AND r.purpose = 'generate' AND ${countedRun('r')}`;

interface ScoringRow {
  output_id: string;
  slug: string;
  tier: Tier;
  version: number;
  title: string;
  criteria_json: string | null;
  overall: number | null;
  comment: string | null;
  blind: number | null;
}

// No created_at or updated_at: scoring mode never sees a time (ADR 0008).
function blindScoreOf(row: ScoringRow, rubricVersion: number): BlindScore | null {
  if (row.criteria_json === null) return null;
  return {
    rubricVersion,
    criteria: JSON.parse(row.criteria_json) as CriteriaValues,
    overall: row.overall!,
    comment: row.comment,
    blind: row.blind === 1,
  };
}

/**
 * The blind scoring queue: every scorable output with the user's score for this rubric, sorted by its handle.
 * A handle is a keyed HMAC of seed and output id, so the order is fixed for a seed but cannot be undone
 * without the server's key. (Sorting by id and shuffling with a public PRNG, as it once did, could be undone
 * by anyone who knows the seed, which gave back the save order.) Selects no target, host, thread or run
 * columns, and returns no output id.
 */
export function scoringQueue(
  db: Db,
  rubric: { id: string; version: number },
  handleFor: (outputId: string) => string,
): ScoringItem[] {
  const rows = db
    .prepare<[string, string], ScoringRow>(
      `SELECT o.id AS output_id, p.slug, p.tier, v.version, v.title,
              s.criteria_json, s.overall, s.comment, s.blind
       FROM output o
       JOIN run r ON r.id = o.run_id
       JOIN prompt_version v ON v.id = r.prompt_version_id
       JOIN prompt p ON p.id = v.prompt_id
       LEFT JOIN score s ON s.output_id = o.id AND s.judge_id = ? AND s.rubric_id = ? AND ${countedScore('s')}
       WHERE ${SCORABLE}`,
    )
    .all(HUMAN_JUDGE_ID, rubric.id);
  return rows
    .map((row) => ({
      handle: handleFor(row.output_id),
      promptLabel: versionLabel(row.slug, row.version),
      promptTitle: row.title,
      slug: row.slug,
      version: row.version,
      tier: row.tier,
      score: blindScoreOf(row, rubric.version),
    }))
    .sort((a, b) => (a.handle < b.handle ? -1 : a.handle > b.handle ? 1 : 0));
}

/** The ids of every scorable output, for resolving a scoring handle. */
export function scorableOutputIds(db: Db): string[] {
  return db
    .prepare<[], { id: string }>(
      `SELECT o.id FROM output o JOIN run r ON r.id = o.run_id WHERE ${SCORABLE}`,
    )
    .all()
    .map((row) => row.id);
}

/** The tier of a scorable output, or undefined when the output is missing or its run is not scorable. */
export function scorableOutputTier(db: Db, outputId: string): Tier | undefined {
  return db
    .prepare<[string], { tier: Tier }>(
      `SELECT p.tier FROM output o
       JOIN run r ON r.id = o.run_id
       JOIN prompt_version v ON v.id = r.prompt_version_id
       JOIN prompt p ON p.id = v.prompt_id
       WHERE o.id = ? AND ${SCORABLE}`,
    )
    .get(outputId)?.tier;
}

export interface HumanScoreWrite {
  outputId: string;
  rubric: { id: string; version: number; criteria: Rubric['criteria'] };
  criteria: CriteriaValues;
  overall: number;
  comment: string | null;
  blind: boolean;
}

/** Inserts the user's score, or edits it in place when this output has one with this rubric. */
export function upsertHumanScore(
  db: Db,
  write: HumanScoreWrite,
  now: Date = new Date(),
): HumanScore {
  const at = now.toISOString();
  // Rubric order, so the stored JSON reads like the form.
  const criteria = Object.fromEntries(
    write.rubric.criteria.map((c) => [c.id, write.criteria[c.id]!]),
  );
  db.prepare(
    `INSERT INTO score (id, output_id, judge_id, rubric_id, criteria_json, overall, comment, blind,
                        created_at, updated_at)
     VALUES (@id, @outputId, @judgeId, @rubricId, @criteria, @overall, @comment, @blind, @at, @at)
     ON CONFLICT (output_id, judge_id, rubric_id) DO UPDATE SET
       criteria_json = excluded.criteria_json, overall = excluded.overall, comment = excluded.comment,
       blind = excluded.blind, updated_at = excluded.updated_at`,
  ).run({
    id: ulid(),
    outputId: write.outputId,
    judgeId: HUMAN_JUDGE_ID,
    rubricId: write.rubric.id,
    criteria: JSON.stringify(criteria),
    overall: write.overall,
    comment: write.comment,
    blind: write.blind ? 1 : 0,
    at,
  });
  const row = db
    .prepare<[string, string, string], { created_at: string; updated_at: string }>(
      'SELECT created_at, updated_at FROM score WHERE output_id = ? AND judge_id = ? AND rubric_id = ?',
    )
    .get(write.outputId, HUMAN_JUDGE_ID, write.rubric.id)!;
  return {
    rubricVersion: write.rubric.version,
    criteria,
    overall: write.overall,
    comment: write.comment,
    blind: write.blind,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
