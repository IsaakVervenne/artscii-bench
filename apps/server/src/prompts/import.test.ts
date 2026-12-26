import { writeFileSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../db/database.ts';
import { runMigrations } from '../db/migrate.ts';
import { readLock, writeLock } from './files.ts';
import { importPrompts } from './import.ts';
import { copyPrompts, editFile, readText } from './test-helpers.ts';

const RELEASED = [
  'koi-pond/v1.md',
  'owl-at-dusk-alive/v1.md',
  'owl-at-dusk/v1.md',
  'owl-at-dusk/v2.md',
  'owl-awakens/v1.md',
  'preambles/v1.md',
  'preambles/v2.md',
  'preambles/v3.md',
  'tulip-bloom/v1.md',
];

describe('importPrompts', () => {
  let db: Db;
  let fixture: ReturnType<typeof copyPrompts>;
  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    fixture = copyPrompts();
  });
  afterEach(() => {
    db.close();
    fixture.cleanup();
  });

  const count = (table: string) =>
    (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

  it('imports the released files once, then nothing', () => {
    const first = importPrompts(db, fixture.dir);
    expect([...first.inserted].sort()).toEqual(RELEASED);
    expect(count('preamble')).toBe(3);
    expect(count('prompt')).toBe(5);
    expect(count('prompt_version')).toBe(6);

    const second = importPrompts(db, fixture.dir);
    expect(second.inserted).toEqual([]);
    expect([...second.unchanged].sort()).toEqual(RELEASED);
    expect(count('prompt_version')).toBe(6);
  });

  it('stores body, params, checks, hash and release time of a version', () => {
    importPrompts(db, fixture.dir);
    const row = db
      .prepare(
        `SELECT p.tier, v.title, v.body, v.params_json, v.checks_json, v.sha256, v.released_at
         FROM prompt_version v JOIN prompt p ON p.id = v.prompt_id WHERE p.slug = 'tulip-bloom'`,
      )
      .get() as {
      tier: string;
      title: string;
      body: string;
      params_json: string;
      checks_json: string;
      sha256: string;
      released_at: string;
    };
    const entry = readLock(fixture.dir).prompts['tulip-bloom@v1']!;
    expect(row.tier).toBe('animated');
    expect(row.title).toBe('Tulip bloom');
    expect(row.body.startsWith('Grow a bouquet of five tulips')).toBe(true);
    expect(JSON.parse(row.params_json)).toEqual({
      duration_s: 12,
      size_limit_kb: 150,
      viewports: ['1280x720', '1080x1920'],
    });
    expect(JSON.parse(row.checks_json)).toMatchObject({ animates: 'required' });
    expect(row.sha256).toBe(entry.sha256);
    expect(row.released_at).toBe(entry.releasedAt);
  });

  it('skips a version file without a lock entry as a draft', () => {
    const v1 = readText(path.join(fixture.dir, 'koi-pond', 'v1.md'));
    writeFileSync(
      path.join(fixture.dir, 'koi-pond', 'v2.md'),
      v1.replace('version: 1', 'version: 2'),
    );
    writeFileSync(path.join(fixture.dir, 'koi-pond', 'v3.md'), 'a draft that does not parse yet');
    const result = importPrompts(db, fixture.dir);
    expect(result.drafts).toEqual(['koi-pond/v2.md', 'koi-pond/v3.md']);
    expect(count('prompt_version')).toBe(6);
  });

  it('refuses, and imports nothing, when a composed hash no longer matches', () => {
    const lock = readLock(fixture.dir);
    lock.prompts['koi-pond@v1']!.composed['agentic/web-on/subagents-off'] = '0'.repeat(64);
    writeLock(lock, fixture.dir);
    expect(() => importPrompts(db, fixture.dir)).toThrow(/Composing koi-pond@v1/);
    expect(count('preamble')).toBe(0);
  });

  it('refuses a released file that no longer matches the lock, and imports nothing', () => {
    editFile(fixture.dir, 'owl-at-dusk/v1.md', (t) => t.replace('an owl', 'a heron'));
    expect(() => importPrompts(db, fixture.dir)).toThrow(
      /prompts\/owl-at-dusk\/v1\.md no longer matches.*add a new version|new version file/s,
    );
    expect(count('prompt_version')).toBe(0);
  });

  it('refuses a released file whose hash differs from the stored row', () => {
    importPrompts(db, fixture.dir);
    // A database that holds another text for the same version, e.g. from a branch that changed it.
    db.prepare(
      `UPDATE prompt_version SET sha256 = 'x' WHERE prompt_id = (SELECT id FROM prompt WHERE slug = 'koi-pond')`,
    ).run();
    expect(() => importPrompts(db, fixture.dir)).toThrow(
      /prompts\/koi-pond\/v1\.md differs from the version stored in the database.*new version/s,
    );
  });

  it('refuses a stored preamble with another hash', () => {
    importPrompts(db, fixture.dir);
    db.prepare(`UPDATE preamble SET sha256 = 'x'`).run();
    expect(() => importPrompts(db, fixture.dir)).toThrow(/prompts\/preambles\/v1\.md differs/);
  });
});
