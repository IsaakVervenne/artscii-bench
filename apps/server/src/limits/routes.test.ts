import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BATCHES_PATH,
  BATCH_PREVIEW_PATH,
  BOARD_PATH,
  LAUNCH_OPTIONS_PATH,
  type BoardSnapshot,
  type LaunchCreated,
  type LaunchOptions,
  type LaunchPreview,
  type LaunchRequest,
} from '@artscii/shared/batches';
import { LIMITS_PATH, type AccountLimitView } from '@artscii/shared/limits';
import { STATE_CHANGE_HEADERS } from '@artscii/shared/security';
import { buildApp } from '../app.ts';
import { createLauncherDirectory } from '../batches/directory.ts';
import {
  createFakeRunner,
  fakeAccountLabels,
  fakeHosts,
  type FakeRunner,
} from '../batches/fake-runner.ts';
import { batchRoutes } from '../batches/routes.ts';
import type { Db } from '../db/database.ts';
import { createJobQueue, type JobQueue } from '../jobs/queue.ts';
import { migratedTestDb } from '../jobs/test-helpers.ts';
import { createFakeAdapter } from '../launcher/fake-adapter.ts';
import { importPrompts } from '../prompts/import.ts';
import { createLimitGate } from './gate.ts';
import { limitRoutes } from './routes.ts';

// The gate wired as index.ts wires it, with the fake runner's canned readings rebased to now: Claude 4 and Claude 1 OK,
// Claude 3 SAVE, Claude 2 STALE, Antigravity and DeepSeek UNKNOWN.
let db: Db;
let cleanup: () => void;
let dataDir: string;
let app: FastifyInstance;
let queue: JobQueue;
let runner: FakeRunner;
let clock: number;
const now = () => new Date(clock);

beforeEach(async () => {
  ({ db, dataDir, cleanup } = migratedTestDb('artscii-limit-routes-'));
  importPrompts(db);
  clock = Date.parse('2026-11-27T10:00:00.000Z');
  const limits = createLimitGate({ db, now, fallbackLabels: fakeAccountLabels() });
  queue = createJobQueue({ db, now, admission: limits });
  const directory = createLauncherDirectory({
    db,
    now,
    limitFor: (h, i, k) => limits.limitFor(h, i, k),
  });
  const adapter = createFakeAdapter({ hosts: fakeHosts(), delayMs: 2000, now });
  const sleep = async (ms: number) => {
    clock += ms;
  };
  runner = createFakeRunner({
    db,
    queue,
    directory,
    dataDir,
    maxOutputBytes: 2 * 1024 * 1024,
    adapter,
    now,
    sleep,
    pollMs: 1000,
  });
  app = buildApp();
  batchRoutes(app, { db, queue, directory, limits, fake: true, now });
  limitRoutes(app, { limits });
  await runner.limits.reportNow();
});

afterEach(async () => {
  await app.close();
  cleanup();
});

const post = (url: string, payload: unknown) =>
  app.inject({ method: 'POST', url, headers: STATE_CHANGE_HEADERS, payload: payload as object });

function request(targets: LaunchRequest['targets'], repeats = 2): LaunchRequest {
  return {
    presetId: 'quick-look',
    override: {
      'host.runs': 'fake-notebook',
      'host.judges': 'fake-studio',
      'run.repeats': repeats,
    },
    prompts: [{ slug: 'tulip-bloom', version: 1 }],
    targets,
    note: null,
    // The estimate lists the judge accounts' limits too, which needs a batch that judges.
    judge: true,
  };
}

describe('limit states in the API', () => {
  it('lists every account once with its state across hosts', async () => {
    const res = await app.inject({ url: LIMITS_PATH });
    expect(res.statusCode).toBe(200);
    const states = Object.fromEntries(
      res.json<AccountLimitView[]>().map((a) => [a.accountLabel, a.state]),
    );
    expect(states).toEqual({
      Antigravity: 'UNKNOWN',
      'Claude 3': 'SAVE',
      'Claude 2': 'STALE',
      'Claude 1': 'OK',
      'Claude 4': 'OK',
      DeepSeek: 'UNKNOWN',
    });
    expect(res.body).not.toContain('fake-acct');
  });

  it('shows each instance with its account state in the launch options', async () => {
    const options = (await app.inject({ url: LAUNCH_OPTIONS_PATH })).json<LaunchOptions>();
    const notebook = options.hosts.find((h) => h.id === 'fake-notebook')!;
    expect(notebook.instances.map((i) => [i.accountLabel, i.limit?.state])).toEqual([
      ['Claude 4', 'OK'],
      ['Claude 3', 'SAVE'],
      ['Antigravity', 'UNKNOWN'],
      ['DeepSeek', 'UNKNOWN'],
    ]);
    // Claude 3 on the offline host is the same account, with the same state from the freshest reading.
    const deepseekHost = options.hosts.find((h) => h.id === 'fake-rack')!;
    expect(deepseekHost.instances.find((i) => i.accountLabel === 'Claude 3')?.limit?.state).toBe(
      'SAVE',
    );
    expect(JSON.stringify(options)).not.toContain('fake-acct');
  });

  it('says in the preview which turns will wait and why', async () => {
    const preview = (
      await post(
        BATCH_PREVIEW_PATH,
        request([
          { providerInstanceId: 'claudeAgent', model: 'claude-opus-5-5' },
          { providerInstanceId: 'claudeAgent_claude_2', model: 'claude-opus-5-5' },
        ]),
      )
    ).json<LaunchPreview>();
    expect(preview.ok).toBe(true);
    const rows = preview.estimate.perAccount.map((a) => ({
      account: a.accountLabel,
      host: a.hostId,
      state: a.limit?.state,
      waiting: a.waitingTurns,
      wait: a.wait?.kind ?? null,
    }));
    expect(rows).toEqual([
      { account: 'Claude 4', host: 'fake-notebook', state: 'OK', waiting: 0, wait: null },
      { account: 'Claude 3', host: 'fake-notebook', state: 'SAVE', waiting: 2, wait: 'limit' },
      { account: 'Claude 1', host: 'fake-studio', state: 'OK', waiting: 0, wait: null },
      { account: 'Antigravity', host: 'fake-studio', state: 'UNKNOWN', waiting: 0, wait: null },
    ]);
  });

  it('keeps the runs of a SAVE account queued, shows why on the board, and runs the others', async () => {
    const created = (
      await post(
        BATCHES_PATH,
        request(
          [
            { providerInstanceId: 'claudeAgent_claude_2', model: 'claude-opus-5-5' },
            { providerInstanceId: 'claudeAgent', model: 'claude-opus-5-5' },
          ],
          1,
        ),
      )
    ).json<LaunchCreated>();
    expect(created.runIds).toHaveLength(2);

    let board = (await app.inject({ url: BOARD_PATH })).json<BoardSnapshot>();
    let runs = board.batches[0]!.runs;
    const accountThree = runs.find((r) => r.targetLabel.includes('Claude 3'))!;
    expect(accountThree.wait).toMatchObject({
      kind: 'limit',
      state: 'SAVE',
      accountLabel: 'Claude 3',
    });
    expect(accountThree.wait?.until).not.toBeNull();
    expect(runs.find((r) => r.targetLabel.includes('Claude 4'))?.wait).toBeNull();

    expect(await runner.tick('fake-notebook')).toBe('ran');
    expect(await runner.tick('fake-notebook')).toBe('idle');
    board = (await app.inject({ url: BOARD_PATH })).json<BoardSnapshot>();
    runs = board.batches[0]!.runs;
    expect(runs.find((r) => r.targetLabel.includes('Claude 4'))?.status).toBe('done');
    expect(runs.find((r) => r.targetLabel.includes('Claude 3'))).toMatchObject({
      status: 'queued',
    });
  });

  it('changes nothing on a GET', async () => {
    const before = db.prepare('SELECT count(*) AS n FROM account_limit').get();
    await app.inject({ url: LIMITS_PATH });
    await app.inject({ url: BOARD_PATH });
    expect(db.prepare('SELECT count(*) AS n FROM account_limit').get()).toEqual(before);
  });
});
