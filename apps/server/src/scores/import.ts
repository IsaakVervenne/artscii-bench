import { ulid } from 'ulid';
import type { Db } from '../db/database.ts';
import { RUBRICS_DIR, RubricFileError, listRubricFiles, readRubricLock } from './files.ts';
import { ADD_A_NEW_RUBRIC_VERSION, verifyRubricLock } from './lock.ts';

export interface RubricImportResult {
  /** File names inserted by this call. */
  inserted: string[];
  /** Released files already in the database with the same hash. */
  unchanged: string[];
  /** Rubric files without a lock entry: drafts, not imported, so nothing can be scored with them yet. */
  drafts: string[];
}

/**
 * Imports every released rubric into the database, in one transaction. Running it again inserts nothing.
 * Refuses, and imports nothing, when a released file differs from its lock entry or from the row stored
 * earlier: scores already point at that row.
 */
export function importRubrics(
  db: Db,
  dir: string = RUBRICS_DIR,
  now: Date = new Date(),
): RubricImportResult {
  // The same checks as the lock test, so a server never imports what `npm test` would refuse.
  const { problems, released } = verifyRubricLock(readRubricLock(dir), dir);
  if (problems.length > 0) {
    throw new RubricFileError(`Rubric import refused.\n- ${problems.join('\n- ')}`);
  }
  const releasedKeys = new Set(released.map((r) => r.file.key));
  const result: RubricImportResult = {
    inserted: [],
    unchanged: [],
    drafts: listRubricFiles(dir).filter((key) => !releasedKeys.has(key)),
  };
  const at = now.toISOString();

  const find = db.prepare<[number], { sha256: string }>(
    'SELECT sha256 FROM rubric WHERE version = ?',
  );
  const insert = db.prepare(
    `INSERT INTO rubric (id, version, title, criteria_json, source, sha256, released_at, imported_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  db.transaction(() => {
    for (const { file, releasedAt } of released) {
      const row = find.get(file.version);
      if (row) {
        if (row.sha256 !== file.sha256) {
          throw new RubricFileError(
            `rubrics/${file.key} differs from the version stored in the database, which scores point at. ${ADD_A_NEW_RUBRIC_VERSION}`,
          );
        }
        result.unchanged.push(file.key);
        continue;
      }
      insert.run(
        ulid(),
        file.version,
        file.rubric.title,
        JSON.stringify(file.rubric.criteria),
        file.source,
        file.sha256,
        releasedAt,
        at,
      );
      result.inserted.push(file.key);
    }
  })();
  return result;
}
