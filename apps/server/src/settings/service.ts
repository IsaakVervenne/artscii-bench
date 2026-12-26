// Validation around the settings store: what may be saved, and what a batch resolves to.
import { ulid } from 'ulid';
import {
  SETTINGS_SNAPSHOT_FORMAT,
  checkResolved,
  parseLayer,
  presetRequestSchema,
  resolveSettings,
  settingDefinition,
  settingsUpdateSchema,
  type BatchSettingsSnapshot,
  type Preset,
  type Scope,
  type SettingsLayer,
  type SettingsProblem,
  type SettingsView,
} from '@artscii/shared/settings';
import type { Db } from '../db/database.ts';
import {
  deletePresetRow,
  findPreset,
  hostExists,
  insertPreset,
  listHosts,
  listPresets,
  presetNameTaken,
  readGlobalLayer,
  updatePresetRow,
  writeGlobalLayer,
} from './store.ts';

/** A refused change, with the HTTP status and one sentence per problem that says what to fix. */
export class SettingsError extends Error {
  readonly statusCode: number;
  readonly problems: SettingsProblem[];
  constructor(statusCode: number, summary: string, problems: SettingsProblem[] = []) {
    super(problems.length > 0 ? `${summary} ${problems.map((p) => p.message).join(' ')}` : summary);
    this.name = 'SettingsError';
    this.statusCode = statusCode;
    this.problems = problems;
  }
}

function issuesText(issues: { path: PropertyKey[]; message: string }[]): string {
  return issues.map((i) => `${i.path.map(String).join('.') || 'body'}: ${i.message}`).join('; ');
}

/** Hosts come from the `host` table, which the shared schema cannot see. */
function hostProblems(db: Db, layer: SettingsLayer): SettingsProblem[] {
  const problems: SettingsProblem[] = [];
  for (const key of ['host.runs', 'host.judges'] as const) {
    const id = layer[key];
    if (typeof id === 'string' && !hostExists(db, id)) {
      problems.push({
        key,
        message: `${settingDefinition(key).label}: there is no host "${id}". Pick one from the list, or leave it empty to choose at each launch.`,
      });
    }
  }
  return problems;
}

function parseOrThrow(scope: Scope, input: unknown, summary: string): SettingsLayer {
  const parsed = parseLayer(scope, input);
  if (!parsed.ok) throw new SettingsError(400, summary, parsed.problems);
  return parsed.layer;
}

export function settingsView(db: Db): SettingsView {
  const stored = readGlobalLayer(db);
  return { global: stored.layer, ignored: stored.ignored, hosts: listHosts(db) };
}

const NOT_SAVED = 'The settings were not saved.';

/**
 * Replaces the global layer. Refused when the result is inconsistent, or when it would make a stored preset
 * inconsistent: a preset that worked yesterday must not fail at launch because of a global change.
 */
export function saveGlobalSettings(db: Db, body: unknown, now: Date = new Date()): SettingsView {
  const request = settingsUpdateSchema.safeParse(body);
  if (!request.success) {
    throw new SettingsError(
      400,
      `${NOT_SAVED} Send {"values": {...}}: ${issuesText(request.error.issues)}`,
    );
  }
  const layer = parseOrThrow('global', request.data.values, NOT_SAVED);
  const problems = [
    ...hostProblems(db, layer),
    ...checkResolved(resolveSettings({ global: layer }).settings),
  ];
  // A problem the global set has already is not repeated for every preset that inherits it.
  const globalMessages = new Set(problems.map((p) => p.message));
  for (const preset of listPresets(db)) {
    for (const problem of checkResolved(
      resolveSettings({ global: layer, preset: preset.settings }).settings,
    )) {
      if (globalMessages.has(problem.message)) continue;
      problems.push({
        key: problem.key,
        message: `With preset "${preset.name}": ${problem.message}`,
      });
    }
  }
  if (problems.length > 0) throw new SettingsError(400, NOT_SAVED, problems);
  writeGlobalLayer(db, layer, now.toISOString());
  return settingsView(db);
}

export function presets(db: Db): Preset[] {
  return listPresets(db);
}

const PRESET_NOT_SAVED = 'The preset was not saved.';

function checkedPreset(
  db: Db,
  body: unknown,
  exceptId: string | null,
): { name: string; settings: SettingsLayer } {
  const request = presetRequestSchema.safeParse(body);
  if (!request.success) {
    throw new SettingsError(
      400,
      `${PRESET_NOT_SAVED} Send {"name": "...", "settings": {...}}: ${issuesText(request.error.issues)}`,
    );
  }
  const { name } = request.data;
  if (presetNameTaken(db, name, exceptId)) {
    throw new SettingsError(
      409,
      `${PRESET_NOT_SAVED} A preset named "${name}" exists already. Pick another name.`,
    );
  }
  const settings = parseOrThrow('preset', request.data.settings, PRESET_NOT_SAVED);
  const global = readGlobalLayer(db).layer;
  const problems = [
    ...hostProblems(db, settings),
    ...checkResolved(resolveSettings({ global, preset: settings }).settings),
  ];
  if (problems.length > 0) throw new SettingsError(400, PRESET_NOT_SAVED, problems);
  return { name, settings };
}

export function createPreset(db: Db, body: unknown, now: Date = new Date()): Preset {
  const checked = checkedPreset(db, body, null);
  const id = ulid();
  insertPreset(db, { id, ...checked }, now.toISOString());
  return findPreset(db, id)!;
}

const NO_PRESET = 'There is no preset with this id. Reload the page to see the current presets.';

export function updatePreset(db: Db, id: string, body: unknown, now: Date = new Date()): Preset {
  if (!findPreset(db, id)) throw new SettingsError(404, NO_PRESET);
  const checked = checkedPreset(db, body, id);
  updatePresetRow(db, { id, ...checked }, now.toISOString());
  return findPreset(db, id)!;
}

export function deletePreset(db: Db, id: string): void {
  const preset = findPreset(db, id);
  if (!preset) throw new SettingsError(404, NO_PRESET);
  if (preset.batchCount > 0) {
    // The batches keep their snapshot either way, but batch.preset_id would point nowhere.
    throw new SettingsError(
      409,
      `"${preset.name}" was used by ${preset.batchCount} batch${preset.batchCount === 1 ? '' : 'es'} and cannot be deleted. Rename it instead, or change its settings.`,
    );
  }
  deletePresetRow(db, id);
}

export interface BatchSettingsRequest {
  presetId?: string | null;
  /** The launch dialog's overrides for this one batch; only batch-scoped keys. */
  override?: unknown;
}

const NOT_LAUNCHED = 'The batch was not created.';

/** The settings a new batch runs with, resolved now. Throws `SettingsError` when they do not hold together. */
export function resolveBatchSettings(
  db: Db,
  request: BatchSettingsRequest,
  now: Date = new Date(),
): BatchSettingsSnapshot {
  const override = parseOrThrow('batch', request.override ?? {}, NOT_LAUNCHED);
  const preset = request.presetId ? findPreset(db, request.presetId) : null;
  if (request.presetId && !preset) {
    throw new SettingsError(404, `${NOT_LAUNCHED} ${NO_PRESET}`);
  }
  const resolved = resolveSettings({
    global: readGlobalLayer(db).layer,
    preset: preset?.settings ?? null,
    batch: override,
  });
  const problems = [...hostProblems(db, resolved.settings), ...checkResolved(resolved.settings)];
  if (problems.length > 0) throw new SettingsError(400, NOT_LAUNCHED, problems);
  return {
    format: SETTINGS_SNAPSHOT_FORMAT,
    resolvedAt: now.toISOString(),
    preset: preset ? { id: preset.id, name: preset.name } : null,
    override,
    ...resolved,
  };
}

export interface CreatedBatch {
  id: string;
  snapshot: BatchSettingsSnapshot;
}

/**
 * Inserts a batch with its resolved settings snapshot. Synchronous, so a launcher can call it inside its own
 * transaction together with the batch's runs.
 */
export function createBatch(
  db: Db,
  request: BatchSettingsRequest & { note?: string | null },
  now: Date = new Date(),
): CreatedBatch {
  const snapshot = resolveBatchSettings(db, request, now);
  const id = ulid();
  db.prepare(
    `INSERT INTO batch (id, created_at, note, preset_id, settings_json)
     VALUES (@id, @createdAt, @note, @presetId, @settings)`,
  ).run({
    id,
    createdAt: snapshot.resolvedAt,
    note: request.note ?? null,
    presetId: snapshot.preset?.id ?? null,
    settings: JSON.stringify(snapshot),
  });
  return { id, snapshot };
}
