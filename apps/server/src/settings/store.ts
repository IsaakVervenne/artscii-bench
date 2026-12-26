// Reads and writes the `setting` and `preset` tables. Validation lives in service.ts; this file only stores.
import {
  isSettingKey,
  parseLayer,
  type HostOption,
  type Preset,
  type Scope,
  type SettingsLayer,
  type SettingsProblem,
} from '@artscii/shared/settings';
import type { Db } from '../db/database.ts';

export interface StoredLayer {
  layer: SettingsLayer;
  /** Stored values that no longer parse, for example after a schema change. They are left out, not deleted. */
  ignored: SettingsProblem[];
}

/** Parses stored values one key at a time, so one stale key does not take the others down with it. */
function parseStored(scope: Scope, entries: [string, unknown][]): StoredLayer {
  const layer: Record<string, unknown> = {};
  const ignored: SettingsProblem[] = [];
  for (const [key, value] of entries) {
    const parsed = parseLayer(scope, { [key]: value });
    if (parsed.ok) {
      Object.assign(layer, parsed.layer);
      continue;
    }
    for (const problem of parsed.problems) {
      ignored.push({
        key: isSettingKey(key) ? key : null,
        message: `Stored value of "${key}" ignored, the default applies: ${problem.message}`,
      });
    }
  }
  return { layer: layer as SettingsLayer, ignored };
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

export function readGlobalLayer(db: Db): StoredLayer {
  const rows = db
    .prepare<[], { key: string; value_json: string }>(
      'SELECT key, value_json FROM setting ORDER BY key',
    )
    .all();
  const entries: [string, unknown][] = [];
  const broken: SettingsProblem[] = [];
  for (const row of rows) {
    const json = parseJson(row.value_json);
    if (json.ok) entries.push([row.key, json.value]);
    else {
      broken.push({
        key: isSettingKey(row.key) ? row.key : null,
        message: `Stored value of "${row.key}" is not JSON and is ignored; the default applies. Save the setting again.`,
      });
    }
  }
  const stored = parseStored('global', entries);
  return { layer: stored.layer, ignored: [...broken, ...stored.ignored] };
}

/** Replaces the whole global layer: a key left out goes back to its default. */
export function writeGlobalLayer(db: Db, layer: SettingsLayer, at: string): void {
  const remove = db.prepare('DELETE FROM setting');
  const insert = db.prepare(
    'INSERT INTO setting (key, value_json, updated_at) VALUES (@key, @value, @at)',
  );
  db.transaction(() => {
    remove.run();
    for (const [key, value] of Object.entries(layer)) {
      if (value === undefined) continue;
      insert.run({ key, value: JSON.stringify(value), at });
    }
  })();
}

export function listHosts(db: Db): HostOption[] {
  return db
    .prepare<[], HostOption>('SELECT id, name, kind FROM host ORDER BY name')
    .all()
    .map((h) => ({ ...h }));
}

export function hostExists(db: Db, id: string): boolean {
  return (
    db.prepare<[string], { one: 1 }>('SELECT 1 AS one FROM host WHERE id = ?').get(id) !== undefined
  );
}

interface PresetRow {
  id: string;
  name: string;
  settings_json: string;
  created_at: string;
  updated_at: string;
  batch_count: number;
}

const PRESET_SELECT = `
  SELECT p.id, p.name, p.settings_json, p.created_at, p.updated_at,
         (SELECT COUNT(*) FROM batch b WHERE b.preset_id = p.id) AS batch_count
  FROM preset p`;

function toPreset(row: PresetRow): Preset {
  const json = parseJson(row.settings_json);
  const isObject =
    json.ok && typeof json.value === 'object' && json.value !== null && !Array.isArray(json.value);
  const stored = isObject
    ? parseStored('preset', Object.entries(json.value as Record<string, unknown>))
    : {
        layer: {},
        ignored: [
          {
            key: null,
            message:
              'The stored overrides of this preset are not a JSON object and are ignored. Save the preset again.',
          },
        ],
      };
  return {
    id: row.id,
    name: row.name,
    settings: stored.layer,
    ignored: stored.ignored,
    batchCount: row.batch_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listPresets(db: Db): Preset[] {
  return db
    .prepare<[], PresetRow>(`${PRESET_SELECT} ORDER BY p.name COLLATE NOCASE`)
    .all()
    .map(toPreset);
}

export function findPreset(db: Db, id: string): Preset | undefined {
  const row = db.prepare<[string], PresetRow>(`${PRESET_SELECT} WHERE p.id = ?`).get(id);
  return row ? toPreset(row) : undefined;
}

/** The id of a preset with this name, ignoring case, other than `exceptId`. */
export function presetNameTaken(db: Db, name: string, exceptId: string | null): boolean {
  return (
    db
      .prepare<[string, string], { id: string }>(
        'SELECT id FROM preset WHERE name = ? COLLATE NOCASE AND id <> ?',
      )
      .get(name, exceptId ?? '') !== undefined
  );
}

export function insertPreset(
  db: Db,
  preset: { id: string; name: string; settings: SettingsLayer },
  at: string,
): void {
  db.prepare(
    `INSERT INTO preset (id, name, settings_json, created_at, updated_at)
     VALUES (@id, @name, @settings, @at, @at)`,
  ).run({ id: preset.id, name: preset.name, settings: JSON.stringify(preset.settings), at });
}

export function updatePresetRow(
  db: Db,
  preset: { id: string; name: string; settings: SettingsLayer },
  at: string,
): void {
  db.prepare(
    'UPDATE preset SET name = @name, settings_json = @settings, updated_at = @at WHERE id = @id',
  ).run({ id: preset.id, name: preset.name, settings: JSON.stringify(preset.settings), at });
}

export function deletePresetRow(db: Db, id: string): void {
  db.prepare('DELETE FROM preset WHERE id = ?').run(id);
}
