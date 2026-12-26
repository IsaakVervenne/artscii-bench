import {
  PREAMBLES_DIR,
  versionPath,
  type ComposeFlags,
  type ComposedPrompt,
} from '@artscii/shared/prompts';
import type { Db } from '../db/database.ts';
import { composePrompt } from '../prompts/compose.ts';
import { parsePreamble } from '../prompts/files.ts';

export interface PromptVersionRow {
  id: string;
  slug: string;
  version: number;
  title: string;
  sha256: string;
  preamble_version: number;
  preamble_source: string;
  body: string;
}

export function findPromptVersion(
  db: Db,
  slug: string,
  version: number,
): PromptVersionRow | undefined {
  return db
    .prepare<[string, number], PromptVersionRow>(
      `SELECT v.id, p.slug, v.version, v.title, v.sha256, pr.version AS preamble_version,
              pr.source AS preamble_source, v.body
       FROM prompt_version v
       JOIN prompt p ON p.id = v.prompt_id
       JOIN preamble pr ON pr.id = v.preamble_id
       WHERE p.slug = ? AND v.version = ?`,
    )
    .get(slug, version);
}

/** Composes from the imported rows, the same way `GET .../composed` does, so the hashes agree. */
export function composeFromRow(row: PromptVersionRow, flags: ComposeFlags): ComposedPrompt {
  const preamble = parsePreamble(
    versionPath(PREAMBLES_DIR, row.preamble_version),
    row.preamble_source,
  );
  return composePrompt({
    preamble,
    prompt: { slug: row.slug, version: row.version, body: row.body },
    flags,
  });
}

/** `run.solid_backing_allowed`: 1 or 0, or NULL when the run's preamble has no solid-backing rule. */
export function dbFlag(value: boolean | null): number | null {
  return value === null ? null : value ? 1 : 0;
}

/** The column read back: null stays null, so a v1 run never shows as "forbidden". */
export function flagFromDb(value: number | null): boolean | null {
  return value === null ? null : value === 1;
}
