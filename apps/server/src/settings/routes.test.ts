import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { STATE_CHANGE_HEADERS } from '@artscii/shared/security';
import {
  PRESETS_PATH,
  SETTINGS_PATH,
  presetPath,
  type Preset,
  type SettingsErrorBody,
  type SettingsView,
} from '@artscii/shared/settings';
import { buildApp } from '../app.ts';
import { openMemoryDatabase, type Db } from '../db/database.ts';
import { runMigrations } from '../db/migrate.ts';
import { settingsRoutes } from './routes.ts';
import { createBatch } from './service.ts';

let db: Db;
let app: FastifyInstance;

beforeEach(() => {
  db = openMemoryDatabase();
  runMigrations(db);
  app = buildApp();
  settingsRoutes(app, { db, now: () => new Date('2026-11-26T12:00:00Z') });
});

afterEach(async () => {
  await app.close();
  db.close();
});

const send = (method: 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({
    method,
    url,
    headers: STATE_CHANGE_HEADERS,
    ...(payload === undefined ? {} : { payload: payload as object }),
  });

describe('settings API', () => {
  it('starts with no global overrides, the manual host and the two seeded presets', async () => {
    const view = (await app.inject({ url: SETTINGS_PATH })).json<SettingsView>();
    expect(view).toEqual({
      global: {},
      ignored: [],
      hosts: [{ id: 'manual', name: 'manual', kind: 'manual' }],
    });
    const presets = (await app.inject({ url: PRESETS_PATH })).json<Preset[]>();
    expect(presets.map((p) => [p.id, p.name, p.settings])).toEqual([
      ['benchmark', 'Benchmark', { 'run.repeats': 3 }],
      ['quick-look', 'Quick look', { 'run.repeats': 1 }],
    ]);
  });

  it('replaces the global layer and keeps only what was sent', async () => {
    let res = await send('PUT', SETTINGS_PATH, {
      values: { 'run.repeats': 2, 'judge.sameFamily': 'exclude' },
    });
    expect(res.statusCode).toBe(200);
    res = await send('PUT', SETTINGS_PATH, { values: { 'judge.sameFamily': 'exclude' } });
    expect(res.json<SettingsView>().global).toEqual({ 'judge.sameFamily': 'exclude' });
  });

  it('refuses a state change without the header', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: SETTINGS_PATH,
      payload: { values: { 'run.repeats': 2 } },
    });
    expect(res.statusCode).toBe(403);
    expect((await app.inject({ url: SETTINGS_PATH })).json<SettingsView>().global).toEqual({});

    const preset = { name: 'Sneaky', settings: {} };
    for (const [method, url, payload] of [
      ['POST', PRESETS_PATH, preset],
      ['PUT', presetPath('quick-look'), preset],
      ['DELETE', presetPath('quick-look'), undefined],
    ] as const) {
      const refused = await app.inject({
        method,
        url,
        ...(payload === undefined ? {} : { payload }),
      });
      expect(refused.statusCode, `${method} ${url}`).toBe(403);
    }
    const presets = (await app.inject({ url: PRESETS_PATH })).json<Preset[]>();
    expect(presets.map((p) => p.name)).toEqual(['Benchmark', 'Quick look']);
  });

  it('answers a bad value with one problem per setting, saying what to fix', async () => {
    const res = await send('PUT', SETTINGS_PATH, {
      values: { 'run.repeats': 11, 'limits.noNew5hPct': 95 },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json<SettingsErrorBody>();
    expect(body.problems).toEqual([
      { key: 'run.repeats', message: 'Repeats: use a whole number from 1 to 10.' },
    ]);
    expect(body.error).toBe(
      'The settings were not saved. Repeats: use a whole number from 1 to 10.',
    );

    const crossField = await send('PUT', SETTINGS_PATH, { values: { 'limits.noNew5hPct': 95 } });
    expect(crossField.json<SettingsErrorBody>().problems[0]!.key).toBe('limits.noNew5hPct');
  });

  it('refuses a global change that would break a stored preset', async () => {
    let res = await send('PUT', presetPath('quick-look'), {
      name: 'Quick look',
      settings: { 'run.repeats': 1, 'judge.holdout': { kind: 'human' } },
    });
    expect(res.statusCode).toBe(200);
    res = await send('PUT', SETTINGS_PATH, { values: { 'judge.reservedAccounts': ['Claude 1'] } });
    expect(res.statusCode).toBe(400);
    const messages = res.json<SettingsErrorBody>().problems.map((p) => p.message);
    // The global panel and held-out judge use Claude 1. Problems the presets only inherit are not repeated; the
    // held-out judge of "Quick look" is the user, so that preset adds nothing new.
    expect(messages.filter((m) => m.startsWith('Panel member claude-opus-5-5'))).toHaveLength(1);
    expect(messages.some((m) => m.startsWith('The held-out judge uses Claude 1'))).toBe(true);
    expect(messages.some((m) => m.startsWith('With preset'))).toBe(false);

    // A conflict that exists only with a preset names the preset.
    res = await send('PUT', presetPath('quick-look'), {
      name: 'Quick look',
      settings: {
        'judge.holdout': {
          kind: 'model',
          family: 'claude',
          model: 'claude-haiku-5-5',
          level: 'high',
          accounts: ['Claude 2'],
        },
      },
    });
    expect(res.statusCode).toBe(200);
    res = await send('PUT', SETTINGS_PATH, { values: { 'judge.reservedAccounts': ['Claude 2'] } });
    expect(res.json<SettingsErrorBody>().problems.map((p) => p.message)).toEqual([
      expect.stringContaining('Panel member claude-opus-5-5 (claude) uses Claude 2'),
      'With preset "Quick look": The held-out judge uses Claude 2, which is kept free. Pick another account, or remove Claude 2 from "Accounts kept free".',
    ]);
  });

  it('creates, renames and deletes a preset', async () => {
    let res = await send('POST', PRESETS_PATH, {
      name: '  One-shot sweep ',
      settings: { 'run.mode': 'one-shot', 'run.repeats': 1 },
    });
    expect(res.statusCode).toBe(201);
    const created = res.json<Preset>();
    expect(created).toMatchObject({ name: 'One-shot sweep', batchCount: 0 });

    res = await send('POST', PRESETS_PATH, { name: 'one-shot SWEEP', settings: {} });
    expect(res.statusCode).toBe(409);
    expect(res.json<SettingsErrorBody>().error).toContain('exists already. Pick another name.');

    res = await send('PUT', presetPath(created.id), { name: 'Sweep', settings: {} });
    expect(res.json<Preset>()).toMatchObject({ name: 'Sweep', settings: {} });

    res = await send('DELETE', presetPath(created.id));
    expect(res.statusCode).toBe(204);
    expect((await app.inject({ url: PRESETS_PATH })).json<Preset[]>()).toHaveLength(2);
    expect((await send('DELETE', presetPath(created.id))).statusCode).toBe(404);
  });

  it('refuses a preset key that is global only, and one-shot with web search', async () => {
    const res = await send('POST', PRESETS_PATH, {
      name: 'Broken',
      settings: { 'timeouts.agenticMin': 5, 'run.mode': 'one-shot', 'run.webSearch': true },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<SettingsErrorBody>().problems.map((p) => p.key)).toEqual([
      'timeouts.agenticMin',
    ]);
    const onlyWeb = await send('POST', PRESETS_PATH, {
      name: 'Broken',
      settings: { 'run.mode': 'one-shot', 'run.webSearch': true },
    });
    expect(onlyWeb.json<SettingsErrorBody>().problems.map((p) => p.key)).toEqual(['run.webSearch']);
  });

  it('keeps a preset that batches used', async () => {
    createBatch(db, { presetId: 'benchmark' });
    const res = await send('DELETE', presetPath('benchmark'));
    expect(res.statusCode).toBe(409);
    expect(res.json<SettingsErrorBody>().error).toBe(
      '"Benchmark" was used by 1 batch and cannot be deleted. Rename it instead, or change its settings.',
    );
    const presets = (await app.inject({ url: PRESETS_PATH })).json<Preset[]>();
    expect(presets.find((p) => p.id === 'benchmark')?.batchCount).toBe(1);
  });

  it('ignores a stored row that no longer parses and says so', async () => {
    db.prepare(
      `INSERT INTO setting (key, value_json, updated_at) VALUES
         ('run.repeats', '"three"', 'x'), ('gone.setting', '1', 'x'), ('loop.maxRounds', '4', 'x')`,
    ).run();
    const view = (await app.inject({ url: SETTINGS_PATH })).json<SettingsView>();
    expect(view.global).toEqual({ 'loop.maxRounds': 4 });
    expect(view.ignored.map((p) => p.key)).toEqual([null, 'run.repeats']);
  });
});
