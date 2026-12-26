// Loads the example pieces of examples/ into a database through the ManualAdapter, the way a person adds an output by
// hand, so a first look at the app needs no model and no account.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseVersionLabel } from '@artscii/shared/prompts';
import { REPO_ROOT } from '../config.ts';
import type { Db } from '../db/database.ts';
import { composeFromRow, findPromptVersion } from '../runs/prompt-version.ts';
import { createManualAdapter } from '../runs/manual-adapter.ts';

export const EXAMPLES_DIR = path.join(REPO_ROOT, 'examples');

export interface Example {
  /** Path under examples/, forward slashes. */
  file: string;
  /** A released prompt version, `tulip-bloom@v1`. */
  prompt: string;
  /** What the results call its maker. */
  model: string;
}

export function readExamples(dir: string = EXAMPLES_DIR): Example[] {
  return JSON.parse(readFileSync(path.join(dir, 'examples.json'), 'utf8')) as Example[];
}

export interface LoadExamplesOptions {
  db: Db;
  dataDir: string;
  maxOutputBytes: number;
  dir?: string;
}

/** Adds every example as a manual one-shot run. Does nothing when the database already holds a run. */
export function loadExamples(options: LoadExamplesOptions): number {
  const { db, dataDir, maxOutputBytes, dir = EXAMPLES_DIR } = options;
  // Any run at all, flagged ones included: this asks whether the folder was used before, and ranks nothing.
  if (db.prepare('SELECT 1 FROM batch LIMIT 1').get()) return 0;
  const adapter = createManualAdapter({ db, dataDir, maxOutputBytes });
  const examples = readExamples(dir);
  // All or none: with half of them stored, the next start would find a run and skip the rest.
  db.transaction(() => {
    for (const { file, prompt, model } of examples) {
      const version = parseVersionLabel(prompt);
      const row = version && findPromptVersion(db, version.slug, version.version);
      if (!row)
        throw new Error(`examples.json names ${prompt}, which is not a released prompt version.`);
      const flags = { webAllowed: false, subagentsAllowed: false, solidBackingAllowed: false };
      const composed = composeFromRow(row, { mode: 'one-shot', ...flags });
      const result = adapter.submit({
        slug: row.slug,
        version: row.version,
        mode: 'one-shot',
        ...flags,
        composedSha256: composed.sha256,
        model,
        family: 'other',
        answer: readFileSync(path.join(dir, file), 'utf8'),
        collectedVia: 'upload',
      });
      if (result.status !== 'done')
        throw new Error(`examples/${file} was not accepted: ${result.message}`);
    }
  })();
  return examples.length;
}
