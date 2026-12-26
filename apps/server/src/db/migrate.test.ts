import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Db } from './database.ts';
import { listMigrations, MIGRATIONS_DIR, runMigrations } from './migrate.ts';

// Only the openDatabase test uses a database file. A file database in WAL mode costs several fsyncs (the switch
// to WAL, the first write, the checkpoint on close), and on a busy host each one waits for every dirty page the
// filesystem holds: on capture-host that made these tests take 1 s each and once 12 s, past vitest's 5 s.
// runMigrations behaves the same on an in-memory database, which never syncs.
let root: string;
let migrationsDir: string;
let db: Db;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'artscii-migrate-'));
  migrationsDir = path.join(root, 'migrations');
  mkdirSync(migrationsDir);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function addMigration(name: string, sql: string): void {
  writeFileSync(path.join(migrationsDir, name), sql);
}

function trail(): string[] {
  const rows = db.prepare('SELECT step FROM trail ORDER BY rowid').all() as { step: string }[];
  return rows.map((r) => r.step);
}

function recorded(): string[] {
  const rows = db.prepare('SELECT name FROM schema_migrations ORDER BY name').all() as {
    name: string;
  }[];
  return rows.map((r) => r.name);
}

describe('runMigrations', () => {
  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
  });

  afterEach(() => {
    db.close();
  });

  it('applies files in name order, whatever order they were written in', () => {
    addMigration('20261202T0900-p1-4-scores.sql', "INSERT INTO trail VALUES ('scores');");
    addMigration('20261201T1000-p0-2-trail.sql', 'CREATE TABLE trail (step TEXT NOT NULL);');
    addMigration('20261201T1100-p1-3-runs.sql', "INSERT INTO trail VALUES ('runs');");

    const result = runMigrations(db, migrationsDir);

    expect(result.applied).toEqual([
      '20261201T1000-p0-2-trail.sql',
      '20261201T1100-p1-3-runs.sql',
      '20261202T0900-p1-4-scores.sql',
    ]);
    expect(trail()).toEqual(['runs', 'scores']);
  });

  it('is idempotent: a second run applies nothing and changes no data', () => {
    addMigration('20261201T1000-p0-2-trail.sql', 'CREATE TABLE trail (step TEXT NOT NULL);');
    addMigration('20261201T1100-p1-3-runs.sql', "INSERT INTO trail VALUES ('runs');");

    runMigrations(db, migrationsDir);
    const again = runMigrations(db, migrationsDir);

    expect(again.applied).toEqual([]);
    expect(trail()).toEqual(['runs']);
    expect(recorded()).toHaveLength(2);
  });

  it('applies only the new file on a re-run, including one with an earlier timestamp', () => {
    addMigration('20261201T1000-p0-2-trail.sql', 'CREATE TABLE trail (step TEXT NOT NULL);');
    addMigration('20261203T1000-p1-5-late.sql', "INSERT INTO trail VALUES ('late');");
    runMigrations(db, migrationsDir);

    // A parallel PR merged afterwards with an older timestamp.
    addMigration('20261202T1000-p1-4-early.sql', "INSERT INTO trail VALUES ('early');");
    const result = runMigrations(db, migrationsDir);

    expect(result.applied).toEqual(['20261202T1000-p1-4-early.sql']);
    expect(trail()).toEqual(['late', 'early']);
  });

  it('rolls back a failing file completely and does not record it', () => {
    addMigration('20261201T1000-p0-2-trail.sql', 'CREATE TABLE trail (step TEXT NOT NULL);');
    addMigration(
      '20261201T1100-p1-3-broken.sql',
      "INSERT INTO trail VALUES ('half'); INSERT INTO no_such_table VALUES (1);",
    );

    expect(() => runMigrations(db, migrationsDir)).toThrow(/20261201T1100-p1-3-broken\.sql failed/);
    expect(trail()).toEqual([]);
    expect(recorded()).toEqual(['20261201T1000-p0-2-trail.sql']);
  });

  it('refuses an applied migration that was edited afterwards', () => {
    addMigration('20261201T1000-p0-2-trail.sql', 'CREATE TABLE trail (step TEXT NOT NULL);');
    runMigrations(db, migrationsDir);
    addMigration('20261201T1000-p0-2-trail.sql', 'CREATE TABLE trail (step TEXT);');

    expect(() => runMigrations(db, migrationsDir)).toThrow(/was edited after it was applied/);
  });

  it('treats a CRLF copy of an applied file as unchanged', () => {
    addMigration('20261201T1000-p0-2-trail.sql', 'CREATE TABLE trail (\n  step TEXT\n);\n');
    runMigrations(db, migrationsDir);
    addMigration('20261201T1000-p0-2-trail.sql', 'CREATE TABLE trail (\r\n  step TEXT\r\n);\r\n');

    expect(runMigrations(db, migrationsDir).applied).toEqual([]);
  });
});

describe('listMigrations', () => {
  it('rejects a .sql file that does not follow the naming rule', () => {
    addMigration('001-init.sql', 'SELECT 1;');
    expect(() => listMigrations(migrationsDir)).toThrow(/Rename 001-init\.sql/);
  });

  it('ignores files that are not SQL', () => {
    writeFileSync(path.join(migrationsDir, 'README.md'), '# notes');
    expect(listMigrations(migrationsDir)).toEqual([]);
  });

  it('accepts every file in the repo migrations folder', () => {
    expect(() => listMigrations(MIGRATIONS_DIR)).not.toThrow();
  });
});

describe('openDatabase', () => {
  // The one test that needs the real file: WAL mode is a property of the file on disk. Its fsyncs can take
  // seconds while another run writes a lot to the same disk, so this test alone gets a longer timeout, and
  // it closes the database itself so the checkpoint on close counts against that timeout, not a hook's 10 s.
  it('opens artscii.sqlite under the data dir in WAL mode', { timeout: 30_000 }, () => {
    const fileDb = openDatabase(path.join(root, 'data'));
    try {
      expect(fileDb.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(fileDb.name).toBe(path.join(root, 'data', 'artscii.sqlite'));
    } finally {
      fileDb.close();
    }
  });
});
