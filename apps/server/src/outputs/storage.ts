// Output files under DATA_DIR:
//   outputs/<prompt-slug>/v<version>/<run-id>/<output-id>/index.html   the output, byte for byte
//   outputs/<prompt-slug>/v<version>/<run-id>/<output-id>/meta.json    a copy of the rows, for browsing
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type {
  CollectedVia,
  Extraction,
  Family,
  OutputSource,
  Purpose,
  TurnKind,
} from '@artscii/shared/runs';
import type { Mode } from '@artscii/shared/prompts';

export const OUTPUTS_DIR = 'outputs';
export const OUTPUT_FILE = 'index.html';
export const META_FILE = 'meta.json';

/** What `meta.json` holds: enough to know what an output is without opening the database. */
export interface OutputMeta {
  format: 1;
  outputId: string;
  runId: string;
  turnId: string;
  batchId: string;
  prompt: { slug: string; version: number; label: string; sha256: string };
  composedSha256: string;
  mode: Mode;
  webAllowed: boolean;
  subagentsAllowed: boolean;
  /** Null for a preamble without the solid-backing rule; absent in files written before the rule existed. */
  solidBackingAllowed?: boolean | null;
  purpose: Purpose;
  target: {
    id: string;
    hostId: string;
    accountId: string | null;
    providerInstanceId: string | null;
    harness: string | null;
    model: string;
    family: Family;
  };
  turn: { ordinal: number; kind: TurnKind; requestedAt: string; completedAt: string | null };
  output: {
    round: number;
    source: OutputSource;
    extraction: Extraction;
    warnings: string[];
    sha256: string;
    bytes: number;
    createdAt: string;
  };
  collectedVia?: CollectedVia;
  /** A follow-up's output: the output it improves on, and what the user asked. */
  followUp?: { parentOutputId: string; text: string; footerVersion: number };
}

/**
 * `outputs/<slug>/v<N>/<run-id>/<output-id>/index.html`, relative to DATA_DIR and with forward slashes, so
 * the stored path means the same on Windows, in Docker and after DATA_DIR moves.
 */
export function outputRelativePath(
  slug: string,
  version: number,
  runId: string,
  outputId: string,
): string {
  for (const part of [slug, runId, outputId]) {
    // Slugs and ULIDs never hold these; the check keeps a bad value from escaping DATA_DIR/outputs.
    if (!/^[A-Za-z0-9-]+$/.test(part)) throw new Error(`Unsafe path segment "${part}"`);
  }
  return [OUTPUTS_DIR, slug, `v${version}`, runId, outputId, OUTPUT_FILE].join('/');
}

/**
 * Resolves a stored relative path against DATA_DIR, or returns null when it would land outside
 * `DATA_DIR/outputs` (a hand-edited row, for example).
 */
export function resolveOutputPath(dataDir: string, relativePath: string): string | null {
  const root = path.resolve(dataDir, OUTPUTS_DIR);
  const full = path.resolve(dataDir, relativePath);
  const rel = path.relative(root, full);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return full;
}

/**
 * Writes `index.html` and `meta.json` into a new folder. `wx` refuses to overwrite: an output file never
 * changes once written. Returns the folder, so a caller whose database write fails can remove it.
 */
export function writeOutputFiles(
  dataDir: string,
  relativePath: string,
  html: string,
  meta: OutputMeta,
): string {
  const file = resolveOutputPath(dataDir, relativePath);
  if (!file) throw new Error(`Output path ${relativePath} is outside DATA_DIR/outputs`);
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, html, { encoding: 'utf8', flag: 'wx' });
  writeFileSync(path.join(dir, META_FILE), `${JSON.stringify(meta, null, 2)}\n`, {
    encoding: 'utf8',
    flag: 'wx',
  });
  return dir;
}

export function removeOutputDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}
