import { versionLabel, type Mode, type Tier } from '@artscii/shared/prompts';
import {
  cellKey,
  mean,
  type Results,
  type ResultsCell,
  type ResultsPrompt,
  type ResultsTarget,
} from '@artscii/shared/results';
import type { Family, HostKind } from '@artscii/shared/runs';
import { HUMAN_JUDGE_ID } from '@artscii/shared/scores';
import type { Db } from '../db/database.ts';
import { countedRun, countedScore } from '../runs/counted.ts';

// What counts in the results: outputs of finished generate runs, the same outputs blind scoring offers.
// Failed runs have no output; judge and loop-review runs produce verdicts; runs flagged as entered by
// mistake are left out through countedRun(), the one rule every stats query shares.
const COUNTED = `r.status = 'done' AND r.purpose = 'generate' AND ${countedRun('r')}`;

interface CellRow {
  output_id: string;
  created_at: string;
  slug: string;
  version: number;
  title: string;
  tier: Tier;
  target_id: string;
  overall: number | null;
}

interface TargetRow {
  id: string;
  label: string;
  model: string;
  family: Family;
  host_kind: HostKind;
  provider_instance_id: string | null;
  options_json: string;
}

export function latestRubric(db: Db): { id: string; version: number } | undefined {
  return db
    .prepare<[], { id: string; version: number }>(
      'SELECT id, version FROM rubric ORDER BY version DESC LIMIT 1',
    )
    .get();
}

/**
 * The user's mean overall score and n per prompt version and target, for one mode and round. Human scores are
 * filtered by rubric (ADR 0006): scores given with two rubric versions are never averaged together. With no
 * rubric, every cell has n = 0.
 */
export function results(
  db: Db,
  filter: { mode: Mode; round: number },
  rubric: { id: string; version: number } | undefined,
): Results {
  const rows = db
    .prepare<[string, string, Mode, number], CellRow>(
      `SELECT o.id AS output_id, o.created_at, p.slug, v.version, v.title, p.tier,
              r.target_id, s.overall
       FROM output o
       JOIN run r ON r.id = o.run_id
       JOIN prompt_version v ON v.id = r.prompt_version_id
       JOIN prompt p ON p.id = v.prompt_id
       LEFT JOIN score s ON s.output_id = o.id AND s.judge_id = ? AND s.rubric_id = ? AND ${countedScore('s')}
       WHERE ${COUNTED} AND r.mode = ? AND o.round = ?
       ORDER BY p.slug, v.version, o.created_at, o.id`,
    )
    // An empty rubric id matches no score, so cells keep their outputs and get n = 0.
    .all(HUMAN_JUDGE_ID, rubric?.id ?? '', filter.mode, filter.round);

  const prompts = new Map<string, ResultsPrompt>();
  const cells = new Map<string, ResultsCell>();
  for (const row of rows) {
    const label = versionLabel(row.slug, row.version);
    if (!prompts.has(label)) {
      prompts.set(label, {
        label,
        slug: row.slug,
        version: row.version,
        title: row.title,
        tier: row.tier,
      });
    }
    const key = cellKey(label, row.target_id);
    let cell = cells.get(key);
    if (!cell) {
      cell = { prompt: label, targetId: row.target_id, mean: null, n: 0, outputs: [] };
      cells.set(key, cell);
    }
    cell.outputs.push({ id: row.output_id, createdAt: row.created_at, overall: row.overall });
  }
  for (const cell of cells.values()) {
    const scored = cell.outputs.flatMap((o) => (o.overall === null ? [] : [o.overall]));
    cell.n = scored.length;
    cell.mean = mean(scored);
  }

  const targets = db
    .prepare<[], TargetRow>(
      `SELECT t.id, t.label, t.model, t.family, h.kind AS host_kind, t.provider_instance_id, t.options_json
       FROM target t
       JOIN host h ON h.id = t.host_id
       WHERE EXISTS (SELECT 1 FROM run r JOIN output o ON o.run_id = r.id
                     WHERE r.target_id = t.id AND ${COUNTED})
       ORDER BY t.label, t.id`,
    )
    .all()
    .map((t): ResultsTarget => ({
      id: t.id,
      label: t.label,
      model: t.model,
      family: t.family,
      hostKind: t.host_kind,
      // A target is one model at one effort, so cells, which are per target, never pool two efforts. A
      // manual target has no provider instance and no options ArtSCII sent.
      options:
        t.provider_instance_id === null
          ? null
          : (JSON.parse(t.options_json) as Record<string, string>),
    }));

  const rounds = db
    .prepare<[Mode], { round: number }>(
      `SELECT DISTINCT o.round FROM output o JOIN run r ON r.id = o.run_id
       WHERE ${COUNTED} AND r.mode = ? ORDER BY o.round`,
    )
    .all(filter.mode)
    .map((r) => r.round);

  return {
    mode: filter.mode,
    round: filter.round,
    rubricVersion: rubric?.version ?? null,
    rounds: rounds.includes(0) ? rounds : [0, ...rounds],
    prompts: [...prompts.values()],
    targets,
    cells: [...cells.values()],
  };
}
