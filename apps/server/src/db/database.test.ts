import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDatabase, openMemoryDatabase, type Db } from './database.ts';
import { listMigrations, MIGRATIONS_DIR, runMigrations } from './migrate.ts';

const SCHEMA_SQL =
  "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name";
const schema = (db: Db) => db.prepare(SCHEMA_SQL).all();

describe('openMemoryDatabase', () => {
  it('has the connection settings of openDatabase, in memory', () => {
    const db = openMemoryDatabase();
    try {
      expect(db.memory).toBe(true);
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(db.pragma('busy_timeout', { simple: true })).toBe(5000);
      expect(db.pragma('journal_mode', { simple: true })).toBe('memory');
    } finally {
      db.close();
    }
  });

  it('enforces foreign keys', () => {
    const db = openMemoryDatabase();
    try {
      db.exec('CREATE TABLE a (id INTEGER PRIMARY KEY)');
      db.exec('CREATE TABLE b (a_id INTEGER REFERENCES a(id))');
      expect(() => db.prepare('INSERT INTO b (a_id) VALUES (1)').run()).toThrow(/FOREIGN KEY/);
    } finally {
      db.close();
    }
  });
});

// The production path, as src/index.ts opens the database: the repo's migrations through openDatabase on a WAL
// file. Most tests run on openMemoryDatabase instead, so this also checks that they get the same schema.
// A file database syncs to disk on the switch to WAL, on writes and on close, which took seconds on a busy disk, so 30 s, with the setup and the close inside the test rather than in a hook.
describe('the real migrations on a WAL file', () => {
  it('apply in full and give the schema the in-memory tests run on', { timeout: 30_000 }, () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'artscii-db-'));
    const fileDb = openDatabase(dataDir);
    const memoryDb = openMemoryDatabase();
    try {
      expect(fileDb.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(runMigrations(fileDb).applied).toEqual(listMigrations(MIGRATIONS_DIR));
      expect(fileDb.pragma('foreign_key_check')).toEqual([]);
      runMigrations(memoryDb);
      expect(schema(memoryDb)).toEqual(schema(fileDb));
    } finally {
      memoryDb.close();
      fileDb.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
