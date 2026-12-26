import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BATCHES_PATH,
  BATCH_PREVIEW_PATH,
  BOARD_PATH,
  LAUNCH_OPTIONS_PATH,
  archivedByHandPath,
  type BatchLaunchRecord,
  type BoardSnapshot,
  type LaunchCreated,
  type LaunchOptions,
  type LaunchPreview,
  type LaunchRequest,
} from '@artscii/shared/batches';
import { runJobPayloadSchema } from '@artscii/shared/launcher';
import { STATE_CHANGE_HEADERS } from '@artscii/shared/security';
import type { BatchSettingsSnapshot } from '@artscii/shared/settings';
import { buildApp } from '../app.ts';
import type { Db } from '../db/database.ts';
import { createJobQueue, type JobQueue } from '../jobs/queue.ts';
import { migratedTestDb } from '../jobs/test-helpers.ts';
import { createFakeAdapter } from '../launcher/fake-adapter.ts';
import { readLock } from '../prompts/files.ts';
import { importPrompts } from '../prompts/import.ts';
import { createLauncherDirectory, type LauncherDirectory } from './directory.ts';
import { createFakeRunner, fakeHosts, type FakeRunner } from './fake-runner.ts';
import { batchRoutes } from './routes.ts';

const MAX_BYTES = 2 * 1024 * 1024;

let db: Db;
let cleanup: () => void;
let dataDir: string;
let app: FastifyInstance;
let queue: JobQueue;
let directory: LauncherDirectory;
let runner: FakeRunner;
let clock: number;
const now = () => new Date(clock);

beforeEach(() => {
  ({ db, dataDir, cleanup } = migratedTestDb('artscii-batches-'));
  importPrompts(db);
  clock = Date.parse('2026-11-27T10:00:00.000Z');
  queue = createJobQueue({ db, now });
  directory = createLauncherDirectory({ db, now });
  const adapter = createFakeAdapter({ hosts: fakeHosts(), delayMs: 2000, now });
  // A sleep that moves the clock, so a fake turn ends without waiting.
  const sleep = async (ms: number) => {
    clock += ms;
  };
  runner = createFakeRunner({
    db,
    queue,
    directory,
    dataDir,
    maxOutputBytes: MAX_BYTES,
    adapter,
    now,
    sleep,
    pollMs: 1000,
  });
  app = buildApp();
  batchRoutes(app, { db, queue, directory, fake: true, now });
});

afterEach(async () => {
  await app.close();
  cleanup();
});

const post = (url: string, payload: unknown) =>
  app.inject({ method: 'POST', url, headers: STATE_CHANGE_HEADERS, payload: payload as object });

function request(overrides: Partial<LaunchRequest> = {}): LaunchRequest {
  return {
    presetId: 'quick-look',
    override: { 'host.runs': 'fake-notebook', 'host.judges': 'fake-studio' },
    prompts: [
      { slug: 'tulip-bloom', version: 1 },
      { slug: 'koi-pond', version: 1 },
    ],
    targets: [
      { providerInstanceId: 'claudeAgent', model: 'claude-opus-5-5' },
      { providerInstanceId: 'antigravity', model: 'gemini-4-neon' },
    ],
    note: null,
    // Most tests here are about the panel and the judge runs it adds; the tests of launches without judges turn it off.
    judge: true,
    ...overrides,
  };
}

function batchSnapshot(batchId: string): BatchSettingsSnapshot & { launch: BatchLaunchRecord } {
  const row = db
    .prepare<[string], { settings_json: string }>('SELECT settings_json FROM batch WHERE id = ?')
    .get(batchId)!;
  return JSON.parse(row.settings_json) as BatchSettingsSnapshot & { launch: BatchLaunchRecord };
}

describe('launch options', () => {
  it('lists the fake hosts with their account labels, the offline one with its problem', async () => {
    const options = (await app.inject({ url: LAUNCH_OPTIONS_PATH })).json<LaunchOptions>();
    expect(options.fake).toBe(true);
    expect(options.hosts.map((h) => [h.id, h.online])).toEqual([
      ['fake-notebook', true],
      ['fake-rack', false],
      ['fake-studio', true],
    ]);
    const notebook = options.hosts.find((h) => h.id === 'fake-notebook')!;
    expect(notebook.instances.map((i) => i.accountLabel)).toEqual([
      'Claude 4',
      'Claude 3',
      'Antigravity',
      'DeepSeek',
    ]);
    // The hashed account key stays on the server.
    expect(JSON.stringify(options)).not.toContain('fake-acct');
    const deepseek = options.hosts.find((h) => h.id === 'fake-rack')!;
    expect(deepseek.problem).toContain('T3 did not answer within 10 s');
    // Registering a host gives it a row, so settings can name it.
    const ids = db
      .prepare<[], { id: string }>(`SELECT id FROM host WHERE kind = 't3' ORDER BY id`)
      .all();
    expect(ids.map((h) => h.id)).toEqual(['fake-notebook', 'fake-rack', 'fake-studio']);
  });
});

// The counts only; the limit fields are null without a gate and are tested in limits/routes.test.ts.
const counts = ({
  hostId,
  accountLabel,
  workerTurns,
  judgeRuns,
}: LaunchPreview['estimate']['perAccount'][number]) => ({
  hostId,
  accountLabel,
  workerTurns,
  judgeRuns,
});

describe('preview', () => {
  it('estimates worker turns and judge runs per account and resolves the panel on the judge host', async () => {
    const preview = (await post(BATCH_PREVIEW_PATH, request())).json<LaunchPreview>();
    expect(preview.problems).toEqual([]);
    expect(preview.ok).toBe(true);
    expect(preview.settings).toMatchObject({ 'run.repeats': 1, 'host.runs': 'fake-notebook' });
    expect(preview.sources).toMatchObject({ 'run.repeats': 'preset', 'host.runs': 'batch' });
    expect(preview.estimate).toMatchObject({
      prompts: 2,
      targets: 2,
      repeats: 1,
      runs: 4,
      workerTurns: 4,
      judgeRuns: 8,
    });
    expect(preview.estimate.perAccount.map(counts)).toEqual([
      { hostId: 'fake-notebook', accountLabel: 'Claude 4', workerTurns: 2, judgeRuns: 0 },
      { hostId: 'fake-notebook', accountLabel: 'Antigravity', workerTurns: 2, judgeRuns: 0 },
      { hostId: 'fake-studio', accountLabel: 'Claude 1', workerTurns: 0, judgeRuns: 4 },
      { hostId: 'fake-studio', accountLabel: 'Antigravity', workerTurns: 0, judgeRuns: 4 },
    ]);
    expect(preview.panel.map((p) => p.ok && p.judge.accountLabel)).toEqual([
      'Claude 1',
      'Antigravity',
    ]);
  });

  it('multiplies by repeats and adds up two targets on one account', async () => {
    const preview = (
      await post(
        BATCH_PREVIEW_PATH,
        request({
          override: {
            'host.runs': 'fake-notebook',
            'host.judges': 'fake-studio',
            'run.repeats': 3,
          },
          targets: [
            { providerInstanceId: 'claudeAgent', model: 'claude-opus-5-5' },
            { providerInstanceId: 'claudeAgent', model: 'claude-sonnet-5-5' },
            { providerInstanceId: 'antigravity', model: 'gemini-4-neon' },
          ],
        }),
      )
    ).json<LaunchPreview>();
    expect(preview.problems).toEqual([]);
    // 2 prompts × 3 targets × 3 repeats; each run is judged by both panel members.
    expect(preview.estimate).toMatchObject({
      prompts: 2,
      targets: 3,
      repeats: 3,
      runs: 18,
      workerTurns: 18,
      judgeRuns: 36,
    });
    expect(preview.estimate.perAccount.map(counts)).toEqual([
      { hostId: 'fake-notebook', accountLabel: 'Claude 4', workerTurns: 12, judgeRuns: 0 },
      { hostId: 'fake-notebook', accountLabel: 'Antigravity', workerTurns: 6, judgeRuns: 0 },
      { hostId: 'fake-studio', accountLabel: 'Claude 1', workerTurns: 0, judgeRuns: 18 },
      { hostId: 'fake-studio', accountLabel: 'Antigravity', workerTurns: 0, judgeRuns: 18 },
    ]);
  });

  it('refuses a panel member that cannot be resolved, naming member and host', async () => {
    const res = await post(
      BATCH_PREVIEW_PATH,
      request({ override: { 'host.runs': 'fake-notebook', 'host.judges': 'fake-notebook' } }),
    );
    const preview = res.json<LaunchPreview>();
    expect(preview.ok).toBe(false);
    const panel = preview.problems.filter((p) => p.field === 'panel');
    expect(panel).toHaveLength(1);
    expect(panel[0]!.message).toContain(
      'Panel member claude-opus-5-5 (claude) cannot be resolved on host fake-notebook',
    );
  });

  it('refuses an unknown account label in a preset panel', async () => {
    db.prepare('UPDATE preset SET settings_json = ? WHERE id = ?').run(
      JSON.stringify({
        'run.repeats': 1,
        'judge.panel': [
          { family: 'claude', model: 'claude-opus-5-5', level: 'high', accounts: ['CX'] },
        ],
      }),
      'quick-look',
    );
    const preview = (await post(BATCH_PREVIEW_PATH, request())).json<LaunchPreview>();
    expect(preview.ok).toBe(false);
    expect(preview.problems.map((p) => p.message).join(' ')).toContain(
      'No account is labelled "CX". Give the account that label, or fix "CX" in the settings',
    );
  });

  it("refuses a placeholder label and a named account no host offers, with accountForLabel's reasons", async () => {
    const account = db.prepare(
      `INSERT INTO account (id, key_hash, label, label_source, kind, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'subscription', '2026-11-27T10:00:00.000Z', '2026-11-27T10:00:00.000Z')`,
    );
    account.run('01ACCT1', 'a'.repeat(64), 'C7', 'seeded');
    account.run('01ACCT2', 'b'.repeat(64), 'C9', 'user');
    db.prepare('UPDATE preset SET settings_json = ? WHERE id = ?').run(
      JSON.stringify({
        'run.repeats': 1,
        'judge.panel': [
          { family: 'claude', model: 'claude-opus-5-5', level: 'high', accounts: ['C7'] },
          // Not the held-out judge (claude-sonnet-5-5), which may not sit on the panel.
          { family: 'claude', model: 'claude-haiku-5-5', level: 'high', accounts: ['c9'] },
          { family: 'gemini', model: 'gemini-4-neon', level: 'high', accounts: ['C9'] },
        ],
      }),
      'quick-look',
    );
    const preview = (await post(BATCH_PREVIEW_PATH, request())).json<LaunchPreview>();
    const panel = preview.problems.filter((p) => p.field === 'panel').map((p) => p.message);
    expect(panel).toHaveLength(3);
    expect(panel[0]).toContain('"C7" is the placeholder the runner gave a new account');
    expect(panel[1]).toContain('The account is labelled "C9", not "c9"');
    expect(panel[2]).toContain('"C9" is on no host ArtSCII has a runner for');
  });

  it('says what is missing, refuses refused and unknown models, and warns about an offline host', async () => {
    const empty = (
      await post(BATCH_PREVIEW_PATH, request({ prompts: [], targets: [], override: {} }))
    ).json<LaunchPreview>();
    expect(empty.problems.map((p) => [p.field, p.message])).toEqual(
      expect.arrayContaining([
        ['prompts', 'Pick at least one prompt version.'],
        ['host.runs', 'Pick a host for runs.'],
        ['targets', 'Pick at least one target.'],
      ]),
    );
    const bad = (
      await post(
        BATCH_PREVIEW_PATH,
        request({
          override: { 'host.runs': 'fake-rack', 'host.judges': 'fake-studio' },
          targets: [
            { providerInstanceId: 'claudeAgent', model: 'claude-opus-5-5' },
            { providerInstanceId: 'claudeAgent', model: 'deepseek-flash' },
          ],
        }),
      )
    ).json<LaunchPreview>();
    // On rack `claudeAgent` is DeepSeek: a Claude slug there is refused, not taken for Claude.
    expect(bad.problems.map((p) => p.message)).toEqual([
      'claude-opus-5-5 on claudeAgent cannot be a target: a Claude slug on a custom endpoint; the endpoint does not serve Claude.',
    ]);
    // Once, at the run host field: the dialog shows each warning next to its field.
    expect(bad.warnings).toHaveLength(1);
    expect(bad.warnings[0]).toMatchObject({ field: 'host.runs' });
    expect(bad.warnings[0]!.message).toContain('Host fake-rack is offline');
    const manual = (
      await post(
        BATCH_PREVIEW_PATH,
        request({ override: { 'host.runs': 'manual', 'host.judges': 'fake-studio' } }),
      )
    ).json<LaunchPreview>();
    expect(manual.problems[0]!.message).toContain('The manual host has no runner');
  });

  it('does not refuse a batch that does not judge for its panel, and counts no judge runs', async () => {
    // A placeholder label and a judge host where the panel does not resolve, as once in a live run.
    db.prepare(
      `INSERT INTO account (id, key_hash, label, label_source, kind, created_at, updated_at)
       VALUES ('01ACCT1', ?, 'C7', 'seeded', 'subscription', '2026-11-27T10:00:00.000Z', '2026-11-27T10:00:00.000Z')`,
    ).run('a'.repeat(64));
    db.prepare('UPDATE preset SET settings_json = ? WHERE id = ?').run(
      JSON.stringify({
        'run.repeats': 1,
        'judge.panel': [
          { family: 'claude', model: 'claude-opus-5-5', level: 'high', accounts: ['C7'] },
        ],
      }),
      'quick-look',
    );
    for (const judgeHost of ['fake-studio', 'fake-rack', null]) {
      const override =
        judgeHost === null
          ? { 'host.runs': 'fake-notebook' }
          : { 'host.runs': 'fake-notebook', 'host.judges': judgeHost };
      const preview = (
        await post(BATCH_PREVIEW_PATH, request({ override, judge: false }))
      ).json<LaunchPreview>();
      expect(preview.problems).toEqual([]);
      expect(preview.ok).toBe(true);
      // No warning about the offline judge host (fake-rack) either: no judge runs would wait there.
      expect(preview.warnings).toEqual([]);
      expect(preview.estimate.judgeRuns).toBe(0);
      expect(preview.estimate.perAccount.every((a) => a.judgeRuns === 0)).toBe(true);
      // The panel is still resolved, so the dialog shows how it stands.
      expect(preview.panel).toHaveLength(1);
      expect(preview.panel[0]!.ok).toBe(false);
    }
    // Absent means the batch does not judge.
    const withoutFlag: Partial<LaunchRequest> = request({ judge: false });
    delete withoutFlag.judge;
    const absent = (await post(BATCH_PREVIEW_PATH, withoutFlag)).json<LaunchPreview>();
    expect(absent.problems).toEqual([]);
  });

  it('takes only a boolean for judge', async () => {
    for (const judge of ['true', 1, null]) {
      const res = await post(BATCH_PREVIEW_PATH, { ...request(), judge });
      const preview = res.json<LaunchPreview>();
      expect(preview.ok).toBe(false);
      expect(preview.problems).toHaveLength(1);
      expect(preview.problems[0]!.message).toContain('The launch request does not parse');
      expect(preview.problems[0]!.message).toContain('judge');
    }
  });

  it('refuses a judging batch without a judge host, saying where to pick one', async () => {
    const preview = (
      await post(BATCH_PREVIEW_PATH, request({ override: { 'host.runs': 'fake-notebook' } }))
    ).json<LaunchPreview>();
    expect(preview.ok).toBe(false);
    const panel = preview.problems.filter((p) => p.field === 'panel').map((p) => p.message);
    expect(panel).toEqual([
      'Panel member claude-opus-5-5 (claude) cannot be resolved: no host for judges is chosen. Pick one under "Host for judges". Or launch the batch without judging.',
      'Panel member gemini-4-neon (gemini) cannot be resolved: no host for judges is chosen. Pick one under "Host for judges". Or launch the batch without judging.',
    ]);
  });

  it('passes settings problems through with their field', async () => {
    const preview = (
      await post(BATCH_PREVIEW_PATH, request({ override: { 'run.repeats': 0 } }))
    ).json<LaunchPreview>();
    expect(preview.ok).toBe(false);
    expect(preview.problems[0]).toMatchObject({ field: 'run.repeats' });
  });
});

describe('launch', () => {
  it('stores the resolved settings and one run and job per prompt version × target × repeat', async () => {
    const res = await post(
      BATCHES_PATH,
      request({
        override: { 'host.runs': 'fake-notebook', 'host.judges': 'fake-studio', 'run.repeats': 2 },
        note: 'first launch',
      }),
    );
    expect(res.statusCode).toBe(201);
    const created = res.json<LaunchCreated>();
    expect(created.runIds).toHaveLength(8);

    const snapshot = batchSnapshot(created.batchId);
    expect(snapshot.format).toBe(1);
    expect(snapshot.preset).toEqual({ id: 'quick-look', name: 'Quick look' });
    expect(snapshot.settings['run.repeats']).toBe(2);
    expect(snapshot.sources['run.repeats']).toBe('batch');
    expect(snapshot.launch.runHost).toBe('fake-notebook');
    expect(snapshot.launch).toMatchObject({ format: 3, judge: true, judgeHost: 'fake-studio' });
    expect(snapshot.launch.panel.map((j) => j.providerInstanceId)).toEqual([
      'claudeAgent_claude_5',
      'antigravity',
    ]);

    const runs = db
      .prepare<
        [string],
        { id: string; status: string; mode: string; web_allowed: number; target_id: string }
      >('SELECT id, status, mode, web_allowed, target_id FROM run WHERE batch_id = ? ORDER BY id')
      .all(created.batchId);
    expect(runs.map((r) => r.id)).toEqual([...created.runIds].sort());
    expect(new Set(runs.map((r) => r.status))).toEqual(new Set(['queued']));
    expect(new Set(runs.map((r) => r.target_id)).size).toBe(2);

    const jobs = db
      .prepare<[], { payload_json: string; status: string }>(`SELECT payload_json, status FROM job`)
      .all();
    expect(jobs).toHaveLength(8);
    const payload = runJobPayloadSchema.parse(JSON.parse(jobs[0]!.payload_json));
    expect(payload.hostId).toBe('fake-notebook');
    expect(payload.threadId).toBeNull();
    expect(payload.message).toContain('tulip');

    // A second launch on the same targets reuses their rows.
    await post(BATCHES_PATH, request());
    expect(db.prepare<[], { n: number }>('SELECT COUNT(*) AS n FROM target').get()!.n).toBe(2);
  });

  it('refuses a launch the preview refuses, and stores nothing', async () => {
    const res = await post(BATCHES_PATH, request({ targets: [] }));
    expect(res.statusCode).toBe(400);
    expect(res.json<LaunchPreview>().problems[0]!.message).toBe('Pick at least one target.');
    expect(db.prepare<[], { n: number }>('SELECT COUNT(*) AS n FROM batch').get()!.n).toBe(0);
    expect(db.prepare<[], { n: number }>('SELECT COUNT(*) AS n FROM job').get()!.n).toBe(0);
  });

  // The solid-backing option reaches the text of a preamble v2 prompt only, and the run records which.
  it('composes the solid-backing sentence the batch chose and stores it on the run, null for a v1 prompt', async () => {
    const lock = readLock();
    for (const allowed of [false, true]) {
      const res = await post(
        BATCHES_PATH,
        request({
          override: {
            'host.runs': 'fake-notebook',
            'run.repeats': 1,
            'run.webSearch': false,
            ...(allowed ? { 'run.solidBacking': true } : {}),
          },
          prompts: [
            { slug: 'owl-awakens', version: 1 },
            { slug: 'owl-at-dusk', version: 1 },
          ],
          targets: [{ providerInstanceId: 'claudeAgent', model: 'claude-opus-5-5' }],
          judge: false,
        }),
      );
      expect(res.statusCode).toBe(201);
      const { batchId } = res.json<LaunchCreated>();
      expect(batchSnapshot(batchId).settings['run.solidBacking']).toBe(allowed);
      const rows = db
        .prepare<
          [string],
          {
            slug: string;
            solid_backing_allowed: number | null;
            composed_sha256: string;
            payload: string;
          }
        >(
          `SELECT p.slug, r.solid_backing_allowed, r.composed_sha256, j.payload_json AS payload
           FROM run r
           JOIN prompt_version v ON v.id = r.prompt_version_id
           JOIN prompt p ON p.id = v.prompt_id
           JOIN job j ON json_extract(j.payload_json, '$.runId') = r.id
           WHERE r.batch_id = ? ORDER BY p.slug`,
        )
        .all(batchId);
      const [dusk, awakens] = rows;
      expect(dusk).toMatchObject({ slug: 'owl-at-dusk', solid_backing_allowed: null });
      expect(dusk!.composed_sha256).toBe(
        lock.prompts['owl-at-dusk@v1']!.composed['agentic/web-off/subagents-off'],
      );
      expect(awakens).toMatchObject({
        slug: 'owl-awakens',
        solid_backing_allowed: allowed ? 1 : 0,
      });
      expect(awakens!.composed_sha256).toBe(
        lock.prompts['owl-awakens@v1']!.composed[
          `agentic/web-off/subagents-off/solid-backing-${allowed ? 'on' : 'off'}`
        ],
      );
      const message = runJobPayloadSchema.parse(JSON.parse(awakens!.payload)).message;
      expect(message).toContain(
        allowed ? 'Solid backing is allowed.' : 'Tone and colour come from the glyphs',
      );
      expect(message).not.toContain('{{solid-backing}}');
    }
  });

  it('launches a batch that does not judge whatever its panel, and keeps the judge settings as they were', async () => {
    const panelSetting = [
      { family: 'claude', model: 'claude-opus-5-5', level: 'high', accounts: ['CX'] },
    ];
    db.prepare('UPDATE preset SET settings_json = ? WHERE id = ?').run(
      JSON.stringify({ 'run.repeats': 1, 'judge.panel': panelSetting }),
      'quick-look',
    );
    const res = await post(
      BATCHES_PATH,
      request({ override: { 'host.runs': 'fake-notebook' }, judge: false }),
    );
    expect(res.statusCode).toBe(201);
    const created = res.json<LaunchCreated>();
    expect(created.runIds).toHaveLength(4);
    const snapshot = batchSnapshot(created.batchId);
    expect(snapshot.launch).toMatchObject({ format: 3, judge: false, judgeHost: null, panel: [] });
    // ADR 0009: the snapshot records the judge settings as they were, resolved or not.
    expect(snapshot.settings['judge.panel']).toEqual(panelSetting);
    expect(snapshot.settings['host.judges']).toBeNull();
  });

  it('refuses a judging batch whose panel does not resolve, naming the member and what to set', async () => {
    db.prepare('UPDATE preset SET settings_json = ? WHERE id = ?').run(
      JSON.stringify({
        'run.repeats': 1,
        'judge.panel': [
          { family: 'claude', model: 'claude-opus-5-5', level: 'high', accounts: ['CX'] },
        ],
      }),
      'quick-look',
    );
    const res = await post(BATCHES_PATH, request({ judge: true }));
    expect(res.statusCode).toBe(400);
    const problems = res.json<LaunchPreview>().problems;
    expect(problems).toHaveLength(1);
    expect(problems[0]!.field).toBe('panel');
    expect(problems[0]!.message).toContain(
      'Panel member claude-opus-5-5 (claude) cannot be resolved on host fake-studio: No account is labelled "CX"',
    );
    expect(problems[0]!.message).toContain(
      "Fix the member's accounts in Settings, or pick another host for judges. Or launch the batch without judging.",
    );
    expect(db.prepare<[], { n: number }>('SELECT COUNT(*) AS n FROM batch').get()!.n).toBe(0);
    expect(db.prepare<[], { n: number }>('SELECT COUNT(*) AS n FROM job').get()!.n).toBe(0);
  });

  it('needs the state-change header', async () => {
    const res = await app.inject({ method: 'POST', url: BATCHES_PATH, payload: request() });
    expect(res.statusCode).toBe(403);
  });
});

describe('fake runner and board', () => {
  it('runs a launched batch to done, with thread links, and the board shows each step', async () => {
    const created = (await post(BATCHES_PATH, request())).json<LaunchCreated>();
    let board = (await app.inject({ url: BOARD_PATH })).json<BoardSnapshot>();
    expect(board.batches).toHaveLength(1);
    expect(board.batches[0]!.presetName).toBe('Quick look');
    expect(board.batches[0]!.counts).toEqual({ queued: 4 });
    expect(board.batches[0]!.runs.map((r) => [r.promptLabel, r.model, r.repeat])).toEqual([
      ['koi-pond@v1', 'gemini-4-neon', 1],
      ['koi-pond@v1', 'claude-opus-5-5', 1],
      ['tulip-bloom@v1', 'gemini-4-neon', 1],
      ['tulip-bloom@v1', 'claude-opus-5-5', 1],
    ]);

    for (let i = 0; i < 4; i++) expect(await runner.tick('fake-notebook')).toBe('ran');
    expect(await runner.tick('fake-notebook')).toBe('idle');
    expect(await runner.tick('fake-rack')).toBe('unhealthy');

    board = (await app.inject({ url: BOARD_PATH })).json<BoardSnapshot>();
    const batch = board.batches.find((b) => b.id === created.batchId)!;
    expect(batch.counts).toEqual({ done: 4 });
    for (const run of batch.runs) {
      expect(run.threadLink).toMatch(/^fake:\/\/thread\/fake:/);
      expect(run.job).toMatchObject({ status: 'done', attempts: 1 });
      // The canned answer is stored as an output; fake-runner.test.ts proves it never counts.
      expect(run.outputId).not.toBeNull();
    }
    // The launch checked every registered host, so each has a health result by now.
    expect(board.hosts.map((h) => [h.id, h.healthy])).toEqual([
      ['fake-notebook', true],
      ['fake-rack', false],
      ['fake-studio', true],
    ]);
    expect(board.hosts[1]!.problem).toContain('T3 did not answer');
    expect(board.archivePending).toEqual([]);
  });

  it('shows a run whose job gave up as failed with what to check, and a needs-approval turn as such', async () => {
    const created = (
      await post(
        BATCHES_PATH,
        request({
          prompts: [{ slug: 'tulip-bloom', version: 1 }],
          targets: [{ providerInstanceId: 'claudeAgent', model: 'claude-opus-5-5' }],
        }),
      )
    ).json<LaunchCreated>();
    const runId = created.runIds[0]!;
    db.prepare(`UPDATE job SET status = 'failed', error = 'Gave up after 3 claims.'`).run();
    let run = (await app.inject({ url: BOARD_PATH })).json<BoardSnapshot>().batches[0]!.runs[0]!;
    expect(run).toMatchObject({ id: runId, status: 'failed', error: 'Gave up after 3 claims.' });

    const approval = createFakeRunner({
      db,
      queue,
      dataDir,
      maxOutputBytes: MAX_BYTES,
      directory: createLauncherDirectory({ db, now }),
      adapter: createFakeAdapter({
        hosts: fakeHosts(),
        delayMs: 0,
        outcome: 'needs-approval',
        now,
      }),
      now,
      sleep: async () => undefined,
    });
    // Later than the first batch, so it is the board's newest.
    clock += 1000;
    await post(
      BATCHES_PATH,
      request({
        prompts: [{ slug: 'koi-pond', version: 1 }],
        targets: [{ providerInstanceId: 'claudeAgent', model: 'claude-opus-5-5' }],
      }),
    );
    expect(await approval.tick('fake-notebook')).toBe('ran');
    run = (await app.inject({ url: BOARD_PATH })).json<BoardSnapshot>().batches[0]!.runs[0]!;
    expect(run.status).toBe('needs-approval');
    expect(run.error).toContain('needs-approval');
  });

  it('lists archive-pending runs with their links until marked by hand', async () => {
    const created = (await post(BATCHES_PATH, request())).json<LaunchCreated>();
    const [first, second] = created.runIds;
    db.prepare(
      `UPDATE run SET status = 'abandoned', t3_thread_id = 'th-1', t3_thread_link = 'http://t3/th-1',
              t3_archive = 'pending', t3_archive_detail = 'no /mcp sign-in on fake-notebook' WHERE id = ?`,
    ).run(first);
    db.prepare(`UPDATE run SET t3_archive = 'archived' WHERE id = ?`).run(second);

    let board = (await app.inject({ url: BOARD_PATH })).json<BoardSnapshot>();
    expect(board.archivePending).toEqual([
      expect.objectContaining({
        runId: first,
        status: 'abandoned',
        threadLink: 'http://t3/th-1',
        detail: 'no /mcp sign-in on fake-notebook',
        hostId: 'fake-notebook',
      }),
    ]);

    const done = await post(archivedByHandPath(first!), {});
    expect(done.statusCode).toBe(204);
    board = (await app.inject({ url: BOARD_PATH })).json<BoardSnapshot>();
    expect(board.archivePending).toEqual([]);
    expect((await post(archivedByHandPath(first!), {})).statusCode).toBe(409);
    expect((await post(archivedByHandPath('01NOPE'), {})).statusCode).toBe(404);
  });
});
