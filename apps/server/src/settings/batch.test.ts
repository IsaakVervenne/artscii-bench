import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BatchSettingsSnapshot } from '@artscii/shared/settings';
import { openMemoryDatabase, type Db } from '../db/database.ts';
import { runMigrations } from '../db/migrate.ts';
import {
  SettingsError,
  createBatch,
  resolveBatchSettings,
  saveGlobalSettings,
  updatePreset,
} from './service.ts';

let db: Db;

beforeEach(() => {
  db = openMemoryDatabase();
  runMigrations(db);
});

afterEach(() => {
  db.close();
});

function storedBatch(id: string): { preset_id: string | null; settings: BatchSettingsSnapshot } {
  const row = db
    .prepare<[string], { preset_id: string | null; settings_json: string }>(
      'SELECT preset_id, settings_json FROM batch WHERE id = ?',
    )
    .get(id)!;
  return {
    preset_id: row.preset_id,
    settings: JSON.parse(row.settings_json) as BatchSettingsSnapshot,
  };
}

describe('batch settings snapshot', () => {
  it('works on a fresh database with no setting rows', () => {
    const snapshot = resolveBatchSettings(db, {}, new Date('2026-11-26T12:00:00Z'));
    expect(snapshot.format).toBe(1);
    expect(snapshot.preset).toBeNull();
    expect(snapshot.settings['run.repeats']).toBe(3);
    expect(snapshot.resolvedAt).toBe('2026-11-26T12:00:00.000Z');
  });

  it('stores the resolved settings and the preset on the batch', () => {
    saveGlobalSettings(db, { values: { 'loop.maxRounds': 5 } });
    const { id } = createBatch(db, {
      presetId: 'quick-look',
      override: { 'run.mode': 'one-shot' },
      note: 'first try',
    });
    const stored = storedBatch(id);
    expect(stored.preset_id).toBe('quick-look');
    expect(stored.settings.preset).toEqual({ id: 'quick-look', name: 'Quick look' });
    expect(stored.settings.override).toEqual({ 'run.mode': 'one-shot' });
    expect(stored.settings.settings).toMatchObject({
      'run.repeats': 1,
      'run.mode': 'one-shot',
      'run.webSearch': false,
      'loop.maxRounds': 5,
    });
    expect(stored.settings.sources).toMatchObject({
      'run.repeats': 'preset',
      'run.mode': 'batch',
      'run.webSearch': 'one-shot',
      'loop.maxRounds': 'global',
      'timeouts.agenticMin': 'default',
    });
  });

  it('leaves old batches unchanged when the settings or the preset change later', () => {
    const { id: oldId } = createBatch(db, { presetId: 'benchmark' });
    const before = storedBatch(oldId);

    saveGlobalSettings(db, { values: { 'loop.maxRounds': 7, 'run.subagents': true } });
    updatePreset(db, 'benchmark', { name: 'Benchmark (5x)', settings: { 'run.repeats': 5 } });
    const { id: newId } = createBatch(db, { presetId: 'benchmark' });

    expect(storedBatch(oldId)).toEqual(before);
    expect(before.settings.settings['run.repeats']).toBe(3);
    expect(before.settings.settings['loop.maxRounds']).toBe(3);
    expect(before.settings.preset?.name).toBe('Benchmark');
    const after = storedBatch(newId).settings;
    expect(after.settings['run.repeats']).toBe(5);
    expect(after.settings['loop.maxRounds']).toBe(7);
    expect(after.settings['run.subagents']).toBe(true);
    expect(after.preset?.name).toBe('Benchmark (5x)');
  });

  it('refuses an override outside the batch scope, an unknown preset and an unknown host', () => {
    const refused = (fn: () => unknown) => {
      try {
        fn();
      } catch (err) {
        if (err instanceof SettingsError) return err;
        throw err;
      }
      throw new Error('expected a SettingsError');
    };
    const scope = refused(() => resolveBatchSettings(db, { override: { 'loop.maxRounds': 1 } }));
    expect(scope.statusCode).toBe(400);
    expect(scope.problems[0]!.message).toBe(
      'Rounds can only be set in the global settings or a preset. Remove it from a batch override.',
    );
    expect(refused(() => resolveBatchSettings(db, { presetId: 'nope' })).statusCode).toBe(404);
    const host = refused(() => createBatch(db, { override: { 'host.runs': 'notebook' } }));
    expect(host.problems[0]!.message).toContain('there is no host "notebook"');
    expect(db.prepare('SELECT COUNT(*) AS n FROM batch').get()).toEqual({ n: 0 });
  });
});
