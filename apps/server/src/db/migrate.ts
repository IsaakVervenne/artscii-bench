import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { Db } from './database.ts';

export const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url));

/** `<YYYYMMDD>T<HHMM>-<unit>-<slug>.sql`, e.g. `20261201T1000-p1-3-runs.sql`. */
export const MIGRATION_NAME = /^\d{8}T\d{4}-[a-z0-9]+(?:-[a-z0-9]+)+\.sql$/;

const TABLE = 'schema_migrations';

export interface MigrationResult {
  /** Files applied by this call, in the order they ran. */
  applied: string[];
}

export function listMigrations(dir: string): string[] {
  const files = readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.sql'));
  const badNames = files.filter((f) => !MIGRATION_NAME.test(f));
  if (badNames.length > 0) {
    throw new Error(
      `Rename ${badNames.join(', ')} in ${dir}: migration files are named ` +
        '<YYYYMMDD>T<HHMM>-<unit>-<slug>.sql, e.g. 20261201T1000-p1-3-runs.sql.',
    );
  }
  // Plain code-unit order, not localeCompare: the order must not depend on the host's locale.
  return files.sort();
}

function checksum(sql: string): string {
  // Normalise line endings so a CRLF checkout on Windows does not look like an edited migration.
  return createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex');
}

/**
 * Applies every migration in `dir` that is not yet recorded, in name order, each in its own transaction.
 * A file with an earlier timestamp that arrives after later ones (two PRs merged out of order) is still
 * applied. Running it again applies nothing.
 */
export function runMigrations(db: Db, dir: string = MIGRATIONS_DIR): MigrationResult {
  db.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (
    name TEXT PRIMARY KEY,
    sha256 TEXT NOT NULL,
    applied_at TEXT NOT NULL
  ) STRICT`);

  const rows = db.prepare(`SELECT name, sha256 FROM ${TABLE}`).all() as {
    name: string;
    sha256: string;
  }[];
  const recorded = new Map(rows.map((r) => [r.name, r.sha256]));
  const record = db.prepare(`INSERT INTO ${TABLE} (name, sha256, applied_at) VALUES (?, ?, ?)`);

  const applied: string[] = [];
  for (const name of listMigrations(dir)) {
    const sql = readFileSync(path.join(dir, name), 'utf8');
    const hash = checksum(sql);
    const previous = recorded.get(name);
    if (previous !== undefined) {
      if (previous !== hash) {
        throw new Error(
          `Migration ${name} was edited after it was applied. Revert the edit and put the change in a ` +
            'new migration file; applied migrations are never changed.',
        );
      }
      continue;
    }
    try {
      db.transaction(() => {
        db.exec(sql);
        record.run(name, hash, new Date().toISOString());
      })();
    } catch (err) {
      throw new Error(
        `Migration ${name} failed and was rolled back; nothing from it was applied. Fix the SQL and ` +
          `restart. Cause: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    applied.push(name);
  }
  return { applied };
}
