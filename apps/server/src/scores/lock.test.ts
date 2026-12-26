import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openMemoryDatabase, type Db } from '../db/database.ts';
import { runMigrations } from '../db/migrate.ts';
import {
  RUBRIC_LOCK_FILE,
  RUBRICS_DIR,
  RubricFileError,
  parseRubric,
  readRubricFile,
  readRubricLock,
  serialiseRubricLock,
} from './files.ts';
import { importRubrics } from './import.ts';
import { ADD_A_NEW_RUBRIC_VERSION, releaseRubric, verifyRubricLock } from './lock.ts';

// The guard behind "a changed rubric is a new version" (ADR 0006): it runs against the real rubrics/.
describe('rubrics/lock.json in the repo', () => {
  it('follows the lock format, and every released rubric matches its hash', () => {
    const { problems, released } = verifyRubricLock(readRubricLock());
    expect(problems, problems.join('\n')).toEqual([]);
    expect(released.map((r) => r.file.key)).toContain('v1.yaml');
  });

  it('is written sorted, two-space indented, with a final newline', () => {
    expect(readFileSync(path.join(RUBRICS_DIR, RUBRIC_LOCK_FILE), 'utf8')).toBe(
      serialiseRubricLock(readRubricLock()),
    );
  });

  it('has rubric v1 as designed', () => {
    const { rubric } = parseRubric('v1.yaml', readRubricFile('v1.yaml')!);
    expect(rubric.criteria.map((c) => [c.name, c.weight])).toEqual([
      ['Fidelity', 1.5],
      ['Glyph craft', 1],
      ['Visual appeal', 1.5],
      ['Motion', 1],
      ['Interaction', 1],
      ['Conversion', 1],
      ['Technical', 1],
      ['Originality', 1],
    ]);
    const tiers = Object.fromEntries(rubric.criteria.map((c) => [c.id, c.tiers]));
    expect(tiers.motion).toEqual(['animated', 'interactive', 'media']);
    expect(tiers.interaction).toEqual(['interactive']);
    expect(tiers.conversion).toEqual(['media']);
    for (const c of rubric.criteria) expect(Object.keys(c.anchors)).toEqual(['1', '3', '5']);
  });
});

describe('rubric lock, release and import', () => {
  let dir: string;
  let db: Db;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'artscii-rubrics-'));
    cpSync(RUBRICS_DIR, dir, { recursive: true });
    db = openMemoryDatabase();
    runMigrations(db);
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const edit = (key: string, change: (t: string) => string) => {
    const file = path.join(dir, key);
    writeFileSync(file, change(readFileSync(file, 'utf8')), 'utf8');
  };

  it('names an edited released rubric and says to add a new version', () => {
    edit('v1.yaml', (t) => t.replace('weight: 1.5', 'weight: 2'));
    const { problems } = verifyRubricLock(readRubricLock(dir), dir);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('rubrics/v1.yaml no longer matches');
    expect(problems[0]).toContain(ADD_A_NEW_RUBRIC_VERSION);
  });

  it('treats a CRLF or BOM checkout as unchanged', () => {
    // A char code, not an escape: editing tools have turned an escaped BOM into a literal one before.
    edit('v1.yaml', (t) => `${String.fromCharCode(0xfeff)}${t.replace(/\n/g, '\r\n')}`);
    expect(verifyRubricLock(readRubricLock(dir), dir).problems).toEqual([]);
  });

  it('reports a released rubric whose file is gone', () => {
    rmSync(path.join(dir, 'v1.yaml'));
    expect(verifyRubricLock(readRubricLock(dir), dir).problems.join()).toContain(
      'rubrics/v1.yaml is released',
    );
  });

  it('releases a new version, refuses to release it twice, and refuses an invalid file', () => {
    writeFileSync(
      path.join(dir, 'v2.yaml'),
      readFileSync(path.join(dir, 'v1.yaml'), 'utf8').replace('version: 1', 'version: 2'),
    );
    const result = releaseRubric('v2', dir, new Date('2026-12-01T10:00:00Z'));
    expect(result.releasedAt).toBe('2026-12-01T10:00:00.000Z');
    expect(readRubricLock(dir).rubrics.v2?.sha256).toBe(result.sha256);
    expect(() => releaseRubric('v2', dir)).toThrow(/already released/);

    writeFileSync(path.join(dir, 'v3.yaml'), 'version: 3\ntitle: x\ncriteria: []\n');
    expect(() => releaseRubric('v3', dir)).toThrow(RubricFileError);
    expect(readRubricLock(dir).rubrics.v3).toBeUndefined();
    expect(() => releaseRubric('rubric-3', dir)).toThrow(/write v<N>/);
  });

  it('imports released rubrics once, skips drafts, and refuses a file that differs from the stored row', () => {
    writeFileSync(path.join(dir, 'v2.yaml'), 'a draft that does not parse yet: [');
    const first = importRubrics(db, dir);
    expect(first).toEqual({ inserted: ['v1.yaml'], unchanged: [], drafts: ['v2.yaml'] });
    expect(importRubrics(db, dir).unchanged).toEqual(['v1.yaml']);

    const row = db.prepare('SELECT version, title, criteria_json FROM rubric').get() as {
      criteria_json: string;
    };
    expect(row).toMatchObject({ version: 1, title: 'Rubric v1' });
    expect(JSON.parse(row.criteria_json)).toHaveLength(8);

    // Someone edits v1 and its lock entry by hand: the lock test cannot see it, the database can.
    edit('v1.yaml', (t) => t.replace('Would stop a scroll', 'Stops a scroll'));
    const lock = readRubricLock(dir);
    lock.rubrics.v1!.sha256 = parseRubric('v1.yaml', readRubricFile('v1.yaml', dir)!).sha256;
    writeFileSync(path.join(dir, RUBRIC_LOCK_FILE), serialiseRubricLock(lock));
    expect(() => importRubrics(db, dir)).toThrow(/differs from the version stored in the database/);
  });

  it('seeds the human judge with the migration', () => {
    expect(db.prepare('SELECT id, kind, label, rubric_id FROM judge').all()).toEqual([
      { id: 'human', kind: 'human', label: 'You', rubric_id: null },
    ]);
  });
});
