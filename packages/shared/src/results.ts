// The first results page: the user's mean overall score and n per prompt version and target.
import { z } from 'zod';
import { MODES, type Mode, type Tier } from './prompts.ts';
import type { Family, HostKind } from './runs.ts';

export const RESULTS_PATH = '/api/results';

/**
 * Manual runs, the only runs of the first slice, are pasted answers from a chat, so one-shot is the mode that
 * has data first. Each mode has its own results; there is no "all modes".
 */
export const DEFAULT_RESULTS_MODE: Mode = 'one-shot';

/** Round 0 only by default, so a third loop round never competes with a first answer. */
export const DEFAULT_RESULTS_ROUND = 0;

export const resultsQuerySchema = z.strictObject({
  mode: z.enum(MODES).default(DEFAULT_RESULTS_MODE),
  round: z.coerce.number().int().min(0).default(DEFAULT_RESULTS_ROUND),
  /** Rubric version of the human scores to average. Left out: the latest released rubric. */
  rubric: z.coerce.number().int().min(1).optional(),
});
export type ResultsQuery = z.infer<typeof resultsQuerySchema>;

export interface ResultsPrompt {
  /** `tulip-bloom@v1`; also the prompt key of a cell. */
  label: string;
  slug: string;
  version: number;
  title: string;
  tier: Tier;
}

/**
 * A target is a model with its options on one account, so two reasoning efforts of one model are two targets and
 * their scores are never averaged together.
 */
export interface ResultsTarget {
  id: string;
  label: string;
  model: string;
  family: Family;
  hostKind: HostKind;
  /** The options its runs were sent with (`{}`: the provider's default); null on the manual host, which cannot know. */
  options: Record<string, string> | null;
}

export interface ResultsOutput {
  id: string;
  createdAt: string;
  /** The user's overall score with the results' rubric; null while the output is not scored. */
  overall: number | null;
}

/** One prompt version and one target under the current filter. */
export interface ResultsCell {
  prompt: string;
  targetId: string;
  /** Mean of the scored outputs' overall scores; null when n is 0. */
  mean: number | null;
  /** How many of `outputs` the user has scored with the results' rubric. */
  n: number;
  /** Every output behind the cell, scored or not, oldest first. */
  outputs: ResultsOutput[];
}

export interface Results {
  mode: Mode;
  round: number;
  /** Null only before any rubric is released. */
  rubricVersion: number | null;
  /** Rounds that have outputs in this mode, so the round filter offers only those; always includes 0. */
  rounds: number[];
  /** Prompt versions with at least one output under the filter, by slug and version. */
  prompts: ResultsPrompt[];
  /**
   * Every target with a finished output in any mode or round, by label. It does not shrink with the filter,
   * so a target keeps its chart colour when the mode or round changes.
   */
  targets: ResultsTarget[];
  /** Only the cells that have outputs under the filter. */
  cells: ResultsCell[];
}

/**
 * The target with its effort, `notebook / Claude 4 / claude-opus-5-5 · provider default`, wherever results name a target:
 * a target is one model at one effort, and two efforts are never pooled. A manual target gets no effort,
 * since ArtSCII sent it none.
 */
export function targetEffortSuffix(target: Pick<ResultsTarget, 'options'>): string {
  if (!target.options) return '';
  const entries = Object.entries(target.options);
  if (entries.length === 0) return ' · provider default';
  return ` · ${entries.map(([id, value]) => `${id} ${value}`).join(', ')}`;
}

export function cellKey(prompt: string, targetId: string): string {
  return `${prompt}\u0000${targetId}`;
}

/** The mean of the numbers, or null for none. */
export function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}
