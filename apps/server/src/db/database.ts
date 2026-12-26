import { mkdirSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export const DB_FILE = 'artscii.sqlite';

export type Db = Database.Database;

export function openDatabase(dataDir: string): Db {
  mkdirSync(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, DB_FILE));
  // WAL lets the UI read while a run writes, and survives a crash mid-write.
  db.pragma('journal_mode = WAL');
  return configure(db);
}

/**
 * A database in memory with the connection settings of `openDatabase`, except WAL, which is a property of a file.
 * For tests: a file database in WAL mode syncs to disk on the switch to WAL, on its first write and on close, and on
 * a busy disk each sync waits for everything else written to it, up to seconds per test.
 */
export function openMemoryDatabase(): Db {
  return configure(new Database(':memory:'));
}

function configure(db: Db): Db {
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  return db;
}
