// The Prompts page: every released prompt version, its finished runs and its composed text per variant.
// Read-only; releasing stays in git (`npm run prompts:release`).
import { MODES, type Mode, type PromptChecks, type PromptParams, type Tier } from './prompts.ts';

export const PROMPT_LIBRARY_PATH = '/api/prompt-library';

/** `GET /api/prompt-library/tulip-bloom@v1`: one version with its composed variants. */
export function promptLibraryVersionPath(label: string): string {
  return `${PROMPT_LIBRARY_PATH}/${encodeURIComponent(label)}`;
}

/** Finished, counted (countedRun) generate runs of one prompt version, per mode: what the results page counts. */
export type RunsByMode = Record<Mode, number>;

export function emptyRunsByMode(): RunsByMode {
  return Object.fromEntries(MODES.map((m) => [m, 0])) as RunsByMode;
}

/** One released prompt version. Drafts are never imported, so they never appear here. */
export interface LibraryVersion {
  /** `tulip-bloom@v1`. */
  label: string;
  slug: string;
  version: number;
  title: string;
  tier: Tier;
  preambleVersion: number;
  /** SHA-256 of the version file, the `sha256` of its lock entry. */
  sha256: string;
  releasedAt: string;
  runs: RunsByMode;
}

/**
 * One composed variant of a version: the text a model gets for one combination of run options. `key` is the
 * variant's key under `composed` in `prompts/lock.json`, so the page needs no list of its own: a new run option shows up as new keys.
 */
export interface LibraryVariant {
  key: string;
  mode: Mode;
  text: string;
  /** SHA-256 of `text`: the lock's hash for this key and what a run records as `composed_sha256`. */
  sha256: string;
  /** Finished, counted generate runs of this version that recorded this hash. */
  runs: number;
  /** The variant the run settings' defaults compose (agentic, web search on, subagents off, solid backing off). */
  isDefault: boolean;
}

export interface LibraryVersionDetail extends LibraryVersion {
  params: PromptParams;
  checks: PromptChecks;
  variants: LibraryVariant[];
  /** Counted runs of this version whose recorded hash is no variant's. Zero unless a composer change slipped by. */
  unmatchedRuns: number;
}
