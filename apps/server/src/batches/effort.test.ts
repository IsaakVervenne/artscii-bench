// The reasoning effort per target: matched against the host's capabilities, sent as the instance's option,
// stored on the target, the run, the job and the batch's launch record, and taken from the settings layers.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BatchLaunchRecord, LaunchRequest } from '@artscii/shared/batches';
import { runJobPayloadSchema, type TargetCapability } from '@artscii/shared/launcher';
import type { BatchSettingsSnapshot } from '@artscii/shared/settings';
import type { Db } from '../db/database.ts';
import { createJobQueue, type JobQueue } from '../jobs/queue.ts';
import { migratedTestDb } from '../jobs/test-helpers.ts';
import { importPrompts } from '../prompts/import.ts';
import { createPreset, presets, updatePreset } from '../settings/service.ts';
import { createLauncherDirectory, type LauncherDirectory } from './directory.ts';
import { launchBatch, LaunchRefused, previewLaunch, type LaunchDeps } from './launch.ts';

const AT = '2026-12-02T12:00:00.000Z';
const now = () => new Date(AT);

const capability = (over: Partial<TargetCapability>): TargetCapability => ({
  hostId: 'notebook',
  providerInstanceId: 'claudeAgent',
  harness: 'claudeAgent',
  authKind: 'subscription',
  accountKey: 'a'.repeat(64),
  label: 'Claude 4',
  models: [
    { slug: 'claude-opus-5-5', family: 'claude', isDefault: true },
    { slug: 'claude-haiku-5-5', family: 'claude', isDefault: false },
  ],
  refusedModels: [],
  options: [
    { id: 'effort', values: ['low', 'medium', 'high', 'max'], default: 'high' },
    // An on/off switch is no effort: it is never matched and never offered.
    { id: 'fastMode', values: ['true', 'false'], default: 'false' },
  ],
  ...over,
});

const CAPABILITIES: TargetCapability[] = [
  capability({}),
  capability({
    providerInstanceId: 'antigravity',
    harness: 'antigravity',
    accountKey: 'b'.repeat(64),
    label: 'Antigravity',
    models: [{ slug: 'gemini-4-neon', family: 'gemini', isDefault: true }],
    options: [{ id: 'thought_level', values: ['low', 'high'], default: 'low' }],
  }),
  capability({
    providerInstanceId: 'claudeAgent_deepseek',
    authKind: 'custom-endpoint',
    accountKey: 'c'.repeat(64),
    label: 'DeepSeek',
    models: [{ slug: 'deepseek-flash', family: 'deepseek', isDefault: true }],
    options: [],
  }),
];

let db: Db;
let cleanup: () => void;
let queue: JobQueue;
let directory: LauncherDirectory;
let deps: LaunchDeps;

beforeEach(() => {
  ({ db, cleanup } = migratedTestDb('artscii-effort-'));
  importPrompts(db);
  db.prepare(
    `INSERT INTO host (id, name, kind, healthy, created_at) VALUES ('notebook', 'notebook', 't3', 1, ?)`,
  ).run(AT);
  // A real host's instances take the labels the user gave their accounts (directory.ts).
  const account = db.prepare(
    `INSERT INTO account (id, key_hash, label, label_source, kind, created_at, updated_at)
     VALUES (?, ?, ?, 'user', 'subscription', ?, ?)`,
  );
  account.run('01ACCOUNTFOUR', 'a'.repeat(64), 'Claude 4', AT, AT);
  account.run('01ACCOUNTAG', 'b'.repeat(64), 'Antigravity', AT, AT);
  account.run('01ACCOUNTDS', 'c'.repeat(64), 'DeepSeek', AT, AT);
  queue = createJobQueue({ db, now });
  directory = createLauncherDirectory({ db, now });
  directory.register('notebook', {
    health: () =>
      Promise.resolve({
        hostId: 'notebook',
        ok: true,
        t3Version: 'v',
        checkedAt: AT,
        problem: null,
      }),
    capabilities: () => Promise.resolve(CAPABILITIES),
  });
  deps = { db, queue, directory, now };
});
afterEach(() => cleanup());

function request(
  targets: LaunchRequest['targets'],
  over: Partial<LaunchRequest> = {},
): LaunchRequest {
  return {
    presetId: null,
    override: { 'host.runs': 'notebook', 'run.repeats': 1 },
    prompts: [{ slug: 'tulip-bloom', version: 1 }],
    targets,
    note: null,
    ...over,
  };
}

const opus = (effort?: string | null) => ({
  providerInstanceId: 'claudeAgent',
  model: 'claude-opus-5-5',
  ...(effort === undefined ? {} : { effort }),
});

function runRows() {
  return db
    .prepare<
      [],
      { options_json: string | null; target_options: string; label: string; model: string }
    >(
      `SELECT r.options_json, t.options_json AS target_options, t.label, t.model
       FROM run r JOIN target t ON t.id = r.target_id ORDER BY r.id`,
    )
    .all();
}

/** In run order: run ids are monotonic, job ids at a frozen clock are not. */
function jobOptions(): Record<string, string>[] {
  return db
    .prepare<[], { payload_json: string }>(
      `SELECT payload_json FROM job WHERE kind = 'run' ORDER BY json_extract(payload_json, '$.runId')`,
    )
    .all()
    .map((j) => runJobPayloadSchema.parse(JSON.parse(j.payload_json)).target.options);
}

function snapshotOf(batchId: string): BatchSettingsSnapshot & { launch: BatchLaunchRecord } {
  const row = db
    .prepare<[string], { settings_json: string }>('SELECT settings_json FROM batch WHERE id = ?')
    .get(batchId)!;
  return JSON.parse(row.settings_json) as BatchSettingsSnapshot & { launch: BatchLaunchRecord };
}

describe('reasoning effort per target', () => {
  it("sends a level or option=value as the instance's own option, and stores it on target, run, job and record", async () => {
    const created = await launchBatch(
      deps,
      request([
        opus('max'),
        { providerInstanceId: 'antigravity', model: 'gemini-4-neon', effort: 'thought_level=high' },
      ]),
    );
    expect(created.preview.problems).toEqual([]);
    expect(runRows()).toEqual([
      {
        options_json: '{"effort":"max"}',
        target_options: '{"effort":"max"}',
        label: 'notebook / Claude 4 / claude-opus-5-5 max',
        model: 'claude-opus-5-5',
      },
      {
        options_json: '{"thought_level":"high"}',
        target_options: '{"thought_level":"high"}',
        label: 'notebook / Antigravity / gemini-4-neon high',
        model: 'gemini-4-neon',
      },
    ]);
    expect(jobOptions()).toEqual([{ effort: 'max' }, { thought_level: 'high' }]);
    const launch = snapshotOf(created.batchId).launch;
    expect(launch.format).toBe(3);
    expect(launch.targets.map((t) => [t.model, t.options, t.effortFrom])).toEqual([
      ['claude-opus-5-5', { effort: 'max' }, 'target'],
      ['gemini-4-neon', { thought_level: 'high' }, 'target'],
    ]);
  });

  it('refuses an effort the instance does not offer, saying what it offers', async () => {
    const preview = await previewLaunch(deps, request([opus('ultra')]));
    expect(preview.ok).toBe(false);
    expect(preview.problems).toEqual([
      {
        field: 'targets',
        message:
          'claude-opus-5-5 on Claude 4 (claudeAgent) has no reasoning effort "ultra": it offers effort: low, medium, high, max. Pick one of those or "Provider default".',
      },
    ]);
    // A named option must be the instance's, and a switch never counts as an effort.
    expect((await previewLaunch(deps, request([opus('thought_level=high')]))).ok).toBe(false);
    expect((await previewLaunch(deps, request([opus('true')]))).ok).toBe(false);
    await expect(launchBatch(deps, request([opus('ultra')]))).rejects.toBeInstanceOf(LaunchRefused);
    expect(runRows()).toEqual([]);
  });

  it("takes the batch's effort unless a target sets its own; the provider default is an explicit choice", async () => {
    const created = await launchBatch(
      deps,
      request([opus(null), { providerInstanceId: 'claudeAgent', model: 'claude-haiku-5-5' }], {
        override: { 'host.runs': 'notebook', 'run.repeats': 1, 'run.effort': 'high' },
      }),
    );
    expect(runRows().map((r) => [r.model, r.options_json])).toEqual([
      ['claude-opus-5-5', '{}'],
      ['claude-haiku-5-5', '{"effort":"high"}'],
    ]);
    expect(jobOptions()).toEqual([{}, { effort: 'high' }]);
    const snapshot = snapshotOf(created.batchId);
    expect(snapshot.settings['run.effort']).toBe('high');
    expect(snapshot.sources['run.effort']).toBe('batch');
    expect(snapshot.launch.targets.map((t) => t.effortFrom)).toEqual(['target', 'batch']);
  });

  it("refuses the batch's effort where the instance lacks it, and runs an instance without efforts at its default", async () => {
    const override = { 'host.runs': 'notebook', 'run.repeats': 1, 'run.effort': 'max' };
    const neon = { providerInstanceId: 'antigravity', model: 'gemini-4-neon' };
    const refused = await previewLaunch(deps, request([neon], { override }));
    expect(refused.problems.map((p) => p.message)).toEqual([
      `gemini-4-neon on Antigravity (antigravity) has no reasoning effort "max" (the batch's reasoning effort): it offers thought_level: low, high. Pick one of those or "Provider default".`,
    ]);

    const deepseek = { providerInstanceId: 'claudeAgent_deepseek', model: 'deepseek-flash' };
    const warned = await previewLaunch(deps, request([deepseek], { override }));
    expect(warned.ok).toBe(true);
    expect(warned.warnings).toEqual([
      {
        field: 'targets',
        message:
          'deepseek-flash on DeepSeek (claudeAgent_deepseek) takes no reasoning effort, so it runs at the provider\'s default instead of "max". Its results are shown apart from those at "max".',
      },
    ]);
    // Asked for on the target itself, an effort the instance cannot take is refused.
    const own = await previewLaunch(deps, request([{ ...deepseek, effort: 'high' }]));
    expect(own.problems.map((p) => p.message)).toEqual([
      'deepseek-flash on DeepSeek (claudeAgent_deepseek) takes no reasoning effort, so "high" cannot be sent. Set its effort to "Provider default".',
    ]);
  });

  it('launches one model at two efforts as two targets, and refuses the same effort twice', async () => {
    const twice = await previewLaunch(deps, request([opus('high'), opus('effort=high')]));
    expect(twice.problems.map((p) => p.message)).toEqual([
      'claude-opus-5-5 on Claude 4 (claudeAgent) at effort high is picked twice.',
    ]);
    await launchBatch(deps, request([opus('high'), opus(null)]));
    const targets = db
      .prepare<[], { options_json: string }>(
        `SELECT options_json FROM target WHERE model = 'claude-opus-5-5' ORDER BY options_json`,
      )
      .all();
    expect(targets.map((t) => t.options_json)).toEqual(['{"effort":"high"}', '{}']);
  });

  it('keeps the effort in a preset and takes it from there into the batch snapshot', async () => {
    const preset = createPreset(
      db,
      { name: 'High effort', settings: { 'run.effort': 'high' } },
      now(),
    );
    expect(presets(db).find((p) => p.id === preset.id)?.settings).toEqual({ 'run.effort': 'high' });
    const created = await launchBatch(
      deps,
      request([opus()], {
        presetId: preset.id,
        override: { 'host.runs': 'notebook', 'run.repeats': 1 },
      }),
    );
    const snapshot = snapshotOf(created.batchId);
    expect(snapshot.preset).toEqual({ id: preset.id, name: 'High effort' });
    expect(snapshot.settings['run.effort']).toBe('high');
    expect(snapshot.sources['run.effort']).toBe('preset');
    expect(runRows().map((r) => r.options_json)).toEqual(['{"effort":"high"}']);

    // Null in a preset is the provider's default, set on purpose; it round-trips as null.
    const cleared = updatePreset(db, preset.id, {
      name: 'High effort',
      settings: { 'run.effort': null },
    });
    expect(cleared.settings).toEqual({ 'run.effort': null });
  });
});
