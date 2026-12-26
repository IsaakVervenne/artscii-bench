// The run options migration adds run.options_json and fills it for the runs before it: a T3 run was sent exactly its target's
// options, a manual run made no T3 call and keeps NULL.
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { importPrompts } from '../prompts/import.ts';
import { findPromptVersion } from '../runs/prompt-version.ts';
import { openMemoryDatabase, type Db } from './database.ts';
import { MIGRATIONS_DIR, runMigrations } from './migrate.ts';

const RUN_OPTIONS = '20261202T1800-issue-126-run-options.sql';
const AT = '2026-12-01T10:00:00.000Z';

let dir: string;
let db: Db;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'artscii-run-options-'));
  db = openMemoryDatabase();
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Copies every migration that sorts before it into the folder; `upTo: true` copies that one too. */
function copyMigrations(upTo: boolean): void {
  for (const name of readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    if (name > RUN_OPTIONS || (name === RUN_OPTIONS && !upTo)) continue;
    copyFileSync(path.join(MIGRATIONS_DIR, name), path.join(dir, name));
  }
}

describe('run options migration', () => {
  it("gives every earlier T3 run its target's options and leaves manual runs unknown", () => {
    copyMigrations(false);
    runMigrations(db, dir);
    importPrompts(db);
    const pv = findPromptVersion(db, 'tulip-bloom', 1)!;
    db.prepare(
      `INSERT INTO host (id, name, kind, created_at) VALUES ('notebook', 'notebook', 't3', ?)`,
    ).run(AT);
    const target = db.prepare(
      `INSERT INTO target (id, host_id, provider_instance_id, harness, model, family, options_json, label, enabled,
                           created_at)
       VALUES (?, ?, ?, ?, ?, 'claude', ?, ?, 1, ?)`,
    );
    target.run(
      'T-DEFAULT',
      'notebook',
      'claudeAgent',
      'claudeAgent',
      'claude-opus-5-5',
      '{}',
      'a',
      AT,
    );
    target.run(
      'T-JUDGE',
      'notebook',
      'claudeAgent',
      'claudeAgent',
      'claude-opus-5-5',
      '{"effort":"high"}',
      'b',
      AT,
    );
    target.run('T-MANUAL', 'manual', null, null, 'claude-opus-5-5', '{}', 'c', AT);
    db.prepare(`INSERT INTO batch (id, created_at, settings_json) VALUES ('B', ?, '{}')`).run(AT);
    const run = db.prepare(
      `INSERT INTO run (id, batch_id, prompt_version_id, target_id, purpose, mode, web_allowed, subagents_allowed,
                        composed_sha256, status, created_at)
       VALUES (?, 'B', ?, ?, 'generate', 'one-shot', 0, 0, ?, 'done', ?)`,
    );
    run.run('R-DEFAULT', pv.id, 'T-DEFAULT', 'f'.repeat(64), AT);
    run.run('R-JUDGE', pv.id, 'T-JUDGE', 'f'.repeat(64), AT);
    run.run('R-MANUAL', pv.id, 'T-MANUAL', 'f'.repeat(64), AT);

    copyMigrations(true);
    expect(runMigrations(db, dir).applied).toEqual([RUN_OPTIONS]);
    expect(
      db.prepare('SELECT id, options_json FROM run ORDER BY id').all() as {
        id: string;
        options_json: string | null;
      }[],
    ).toEqual([
      { id: 'R-DEFAULT', options_json: '{}' },
      { id: 'R-JUDGE', options_json: '{"effort":"high"}' },
      { id: 'R-MANUAL', options_json: null },
    ]);
    // The column takes JSON only.
    expect(() =>
      db.prepare(`UPDATE run SET options_json = 'high' WHERE id = 'R-MANUAL'`).run(),
    ).toThrow(/CHECK constraint/);
  });
});
