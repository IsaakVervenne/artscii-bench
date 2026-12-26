import { ulid } from 'ulid';
import { PREAMBLES_DIR, versionPath } from '@artscii/shared/prompts';
import type { Db } from '../db/database.ts';
import { PROMPTS_DIR, PromptFileError, listVersionFiles, readLock } from './files.ts';
import { ADD_A_NEW_VERSION, verifyLock } from './lock.ts';

export interface ImportResult {
  /** Lock keys inserted by this call. */
  inserted: string[];
  /** Released files already in the database with the same hash. */
  unchanged: string[];
  /** Version files without a lock entry: drafts, not imported, so no run can use them yet. */
  drafts: string[];
}

/**
 * Imports every released preamble and prompt version into the database, in one transaction. Running it
 * again inserts nothing. Refuses, and imports nothing, when a released file differs from its lock entry or
 * from the row stored earlier: results already point at that row's text.
 */
export function importPrompts(
  db: Db,
  dir: string = PROMPTS_DIR,
  now: Date = new Date(),
): ImportResult {
  // The same checks as the lock test, so a server never imports what `npm test` would refuse.
  const { problems, released } = verifyLock(readLock(dir), dir);
  if (problems.length > 0) {
    throw new PromptFileError(`Prompt import refused.\n- ${problems.join('\n- ')}`);
  }
  const releasedKeys = new Set([
    ...[...released.preambles.values()].map((p) => p.file.key),
    ...released.prompts.map((p) => p.file.key),
  ]);

  const result: ImportResult = {
    inserted: [],
    unchanged: [],
    drafts: listVersionFiles(dir).filter((key) => !releasedKeys.has(key)),
  };
  const at = now.toISOString();

  const findPreamble = db.prepare<[number], { id: string; sha256: string }>(
    'SELECT id, sha256 FROM preamble WHERE version = ?',
  );
  const insertPreamble = db.prepare(
    'INSERT INTO preamble (id, version, source, sha256, released_at, imported_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const findPrompt = db.prepare<[string], { id: string; tier: string }>(
    'SELECT id, tier FROM prompt WHERE slug = ?',
  );
  const insertPrompt = db.prepare(
    'INSERT INTO prompt (id, slug, tier, created_at) VALUES (?, ?, ?, ?)',
  );
  const findVersion = db.prepare<[string, number], { sha256: string }>(
    'SELECT sha256 FROM prompt_version WHERE prompt_id = ? AND version = ?',
  );
  const insertVersion = db.prepare(
    `INSERT INTO prompt_version (id, prompt_id, version, title, preamble_id, body, params_json, checks_json,
       sha256, released_at, imported_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const storedDiffers = (key: string) =>
    new PromptFileError(
      `prompts/${key} differs from the version stored in the database, which results point at. ${ADD_A_NEW_VERSION}`,
    );

  db.transaction(() => {
    const preambleIds = new Map<number, string>();
    for (const { file: p, entry } of released.preambles.values()) {
      const row = findPreamble.get(p.version);
      if (row) {
        if (row.sha256 !== p.sha256) throw storedDiffers(p.key);
        preambleIds.set(p.version, row.id);
        result.unchanged.push(p.key);
      } else {
        const id = ulid();
        insertPreamble.run(id, p.version, p.source, p.sha256, entry.releasedAt, at);
        preambleIds.set(p.version, id);
        result.inserted.push(p.key);
      }
    }

    for (const { file: p, entry } of released.prompts) {
      const fm = p.frontMatter;
      let prompt = findPrompt.get(p.slug);
      if (!prompt) {
        prompt = { id: ulid(), tier: fm.tier };
        insertPrompt.run(prompt.id, p.slug, fm.tier, at);
      } else if (prompt.tier !== fm.tier) {
        throw new PromptFileError(
          `prompts/${p.key} has tier ${fm.tier}, but ${p.slug} is a ${prompt.tier} prompt. A prompt keeps its tier; ` +
            'use a new slug for a different tier.',
        );
      }
      const row = findVersion.get(prompt.id, p.version);
      if (row) {
        if (row.sha256 !== p.sha256) throw storedDiffers(p.key);
        result.unchanged.push(p.key);
        continue;
      }
      const preambleId = preambleIds.get(fm.preamble);
      // verifyLock above guarantees this; the check keeps a future refactor honest.
      if (!preambleId) {
        throw new PromptFileError(
          `prompts/${versionPath(PREAMBLES_DIR, fm.preamble)} is not imported.`,
        );
      }
      insertVersion.run(
        ulid(),
        prompt.id,
        p.version,
        fm.title,
        preambleId,
        p.body,
        JSON.stringify(p.params),
        JSON.stringify(fm.checks),
        p.sha256,
        entry.releasedAt,
        at,
      );
      result.inserted.push(p.key);
    }
  })();

  return result;
}
