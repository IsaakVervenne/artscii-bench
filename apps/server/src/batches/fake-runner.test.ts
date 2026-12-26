import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BATCHES_PATH,
  BOARD_PATH,
  type BoardSnapshot,
  type LaunchCreated,
  type LaunchRequest,
} from '@artscii/shared/batches';
import {
  followUpApiPath,
  runHistoryApiPath,
  type FollowUpResponse,
  type RunHistory,
} from '@artscii/shared/followups';
import type { Mode } from '@artscii/shared/prompts';
import { STATE_CHANGE_HEADERS } from '@artscii/shared/security';
import { buildApp } from '../app.ts';
import { createCaptureStore } from '../captures/store.ts';
import type { Db } from '../db/database.ts';
import { followUpRoutes } from '../followups/routes.ts';
import { createJobQueue, type JobQueue } from '../jobs/queue.ts';
import { migratedTestDb } from '../jobs/test-helpers.ts';
import { createFakeAdapter } from '../launcher/fake-adapter.ts';
import { FAKE_OUTPUT_HTML } from '../launcher/fake-capabilities.ts';
import { createStoredOutputResolver } from '../outputs/resolver.ts';
import { resolveOutputPath, type OutputMeta } from '../outputs/storage.ts';
import { importPrompts } from '../prompts/import.ts';
import { createSigner } from '../render/signing.ts';
import { results } from '../results/queries.ts';
import { FAKE_RUN_FLAG_REASON } from '../runs/counted.ts';
import { listRuns } from '../runs/queries.ts';
import { scorableOutputIds } from '../scores/queries.ts';
import { createLauncherDirectory, type LauncherDirectory } from './directory.ts';
import {
  FAKE_ARCHIVE_DETAIL,
  createFakeRunner,
  fakeHosts,
  type FakeRunner,
  type FakeRunnerOptions,
} from './fake-runner.ts';
import { batchRoutes } from './routes.ts';

const MAX_BYTES = 2 * 1024 * 1024;

let db: Db;
let dataDir: string;
let cleanup: () => void;
let app: FastifyInstance;
let queue: JobQueue;
let directory: LauncherDirectory;
let clock: number;
const now = () => new Date(clock);
// A sleep that moves the clock, so a fake turn ends without waiting.
const sleep = async (ms: number) => {
  clock += ms;
};

function fakeRunner(overrides: Partial<FakeRunnerOptions> = {}): FakeRunner {
  return createFakeRunner({
    db,
    queue,
    directory,
    dataDir,
    maxOutputBytes: MAX_BYTES,
    adapter: createFakeAdapter({ hosts: fakeHosts(), delayMs: 2000, now }),
    now,
    sleep,
    pollMs: 1000,
    ...overrides,
  });
}

beforeEach(() => {
  ({ db, dataDir, cleanup } = migratedTestDb('artscii-fake-runner-'));
  importPrompts(db);
  clock = Date.parse('2026-11-27T10:00:00.000Z');
  queue = createJobQueue({ db, now });
  directory = createLauncherDirectory({ db, now });
  app = buildApp();
  batchRoutes(app, { db, queue, directory, fake: true, now });
  followUpRoutes(app, { db, queue, dataDir, maxOutputBytes: MAX_BYTES });
});

afterEach(async () => {
  await app.close();
  cleanup();
});

const post = (url: string, payload: unknown) =>
  app.inject({ method: 'POST', url, headers: STATE_CHANGE_HEADERS, payload: payload as object });

const oneRun: LaunchRequest = {
  presetId: 'quick-look',
  override: { 'host.runs': 'fake-notebook', 'host.judges': 'fake-studio' },
  prompts: [{ slug: 'tulip-bloom', version: 1 }],
  targets: [{ providerInstanceId: 'claudeAgent', model: 'claude-opus-5-5' }],
  note: null,
};

async function launchOne(runner: FakeRunner): Promise<{ runId: string; outputId: string }> {
  const created = (await post(BATCHES_PATH, oneRun)).json<LaunchCreated>();
  expect(await runner.tick('fake-notebook')).toBe('ran');
  const run = (await app.inject({ url: BOARD_PATH })).json<BoardSnapshot>().batches[0]!.runs[0]!;
  expect(run.id).toBe(created.runIds[0]);
  return { runId: run.id, outputId: run.outputId! };
}

interface OutputRow {
  id: string;
  run_id: string;
  round: number;
  source: string;
  path: string;
  parent_output_id: string | null;
}

const outputsOf = (runId: string) =>
  db
    .prepare<[string], OutputRow>(
      'SELECT id, run_id, round, source, path, parent_output_id FROM output WHERE run_id = ? ORDER BY round',
    )
    .all(runId);

describe('fake runner outputs', () => {
  it('stores the canned answer as a real output that the board links to', async () => {
    const runner = fakeRunner();
    const { runId, outputId } = await launchOne(runner);

    const board = (await app.inject({ url: BOARD_PATH })).json<BoardSnapshot>();
    const run = board.batches[0]!.runs[0]!;
    expect(run).toMatchObject({ status: 'done', hostId: 'fake-notebook', outputId });
    // Nothing to archive in T3, so the run does not wait in the board's archive list.
    expect(board.archivePending).toEqual([]);
    expect(
      db
        .prepare<[string], { t3_archive: string; t3_archive_detail: string }>(
          'SELECT t3_archive, t3_archive_detail FROM run WHERE id = ?',
        )
        .get(runId),
    ).toEqual({ t3_archive: 'archived', t3_archive_detail: FAKE_ARCHIVE_DETAIL });

    // Where every output goes: DATA_DIR/outputs/<slug>/v<N>/<run>/<output>/index.html, with meta.json.
    const [row] = outputsOf(runId);
    expect(row).toMatchObject({ id: outputId, round: 0, source: 'initial' });
    expect(row!.path).toBe(`outputs/tulip-bloom/v1/${runId}/${outputId}/index.html`);
    const file = resolveOutputPath(dataDir, row!.path)!;
    expect(readFileSync(file, 'utf8')).toBe(FAKE_OUTPUT_HTML);
    const meta = JSON.parse(
      readFileSync(path.join(path.dirname(file), 'meta.json'), 'utf8'),
    ) as OutputMeta;
    expect(meta).toMatchObject({ outputId, runId, target: { hostId: 'fake-notebook' } });

    // The output view resolves it like any other output, so it renders in the sandboxed frame.
    expect(await createStoredOutputResolver(db, dataDir).resolve(outputId)).toBe(file);

    const turn = db
      .prepare<[string], { status: string; kind: string }>(
        'SELECT status, kind FROM turn WHERE run_id = ?',
      )
      .get(runId);
    expect(turn).toEqual({ status: 'done', kind: 'initial' });
  });

  it('keeps fake outputs out of results, the scoring queue and the run list, but captures them', async () => {
    const runner = fakeRunner();
    const { runId, outputId } = await launchOne(runner);

    const flag = db
      .prepare<[string], { flagged_at: string | null; flag_reason: string | null; mode: Mode }>(
        'SELECT flagged_at, flag_reason, mode FROM run WHERE id = ?',
      )
      .get(runId)!;
    expect(flag.flagged_at).not.toBeNull();
    expect(flag.flag_reason).toBe(FAKE_RUN_FLAG_REASON);

    const res = JSON.stringify(results(db, { mode: flag.mode, round: 0 }, undefined));
    expect(res).not.toContain(outputId);
    expect(res).not.toContain('fake-notebook');
    expect(scorableOutputIds(db)).not.toContain(outputId);
    expect(listRuns(db, 100).map((r) => r.id)).not.toContain(runId);
    expect(listRuns(db, 100, { includeFlagged: true }).map((r) => r.id)).toContain(runId);

    // The capture sweep takes it: trying the capture path is part of what the fake launcher is for.
    const captures = createCaptureStore({
      db,
      dataDir,
      queue,
      signer: createSigner(Buffer.alloc(32, 5), 600),
      resolver: createStoredOutputResolver(db, dataDir),
      renderOrigin: 'http://127.0.0.1:8788',
      now,
    });
    expect(captures.enqueueMissing()).toHaveLength(1);
    const job = db
      .prepare<[], { payload_json: string }>(`SELECT payload_json FROM job WHERE kind = 'capture'`)
      .get()!;
    expect(JSON.parse(job.payload_json)).toMatchObject({ outputId });
  });

  it('keeps a run flagged as entered by mistake off the board, unlike a fake run', async () => {
    const runner = fakeRunner();
    const { runId } = await launchOne(runner);
    // A T3 run cannot be flagged by hand yet; set the flag as if it had been, on a non-fake host.
    db.prepare(
      `INSERT INTO host (id, name, kind, created_at) VALUES ('notebook', 'notebook', 't3', ?)`,
    ).run(now().toISOString());
    db.prepare(`UPDATE target SET host_id = 'notebook'`).run();
    expect((await app.inject({ url: BOARD_PATH })).json<BoardSnapshot>().batches).toEqual([]);
    db.prepare(`UPDATE target SET host_id = 'fake-notebook'`).run();
    const board = (await app.inject({ url: BOARD_PATH })).json<BoardSnapshot>();
    expect(board.batches[0]!.runs.map((r) => r.id)).toEqual([runId]);
  });

  it('stores a failed fake turn as a failed run without an output', async () => {
    const runner = fakeRunner({
      adapter: createFakeAdapter({ hosts: fakeHosts(), delayMs: 0, outcome: 'failed', now }),
    });
    const created = (await post(BATCHES_PATH, oneRun)).json<LaunchCreated>();
    expect(await runner.tick('fake-notebook')).toBe('ran');
    const run = (await app.inject({ url: BOARD_PATH })).json<BoardSnapshot>().batches[0]!.runs[0]!;
    expect(run).toMatchObject({ id: created.runIds[0], status: 'failed', outputId: null });
    expect(run.error).toContain('the fake turn was set to fail');
    expect(outputsOf(run.id)).toEqual([]);
  });
});

describe('fake runner follow-ups', () => {
  it('answers a follow-up with the canned output, as round 1 on the same thread', async () => {
    const runner = fakeRunner();
    const { runId, outputId } = await launchOne(runner);

    const queued = await post(followUpApiPath(outputId), { text: 'Make it pink.' });
    expect(queued.statusCode).toBe(201);
    expect(queued.json<FollowUpResponse>()).toMatchObject({ runId, ordinal: 1 });

    expect(await runner.tick('fake-notebook')).toBe('ran');
    expect(await runner.tick('fake-notebook')).toBe('idle');

    const [first, second] = outputsOf(runId);
    expect(first!.id).toBe(outputId);
    expect(second).toMatchObject({ round: 1, source: 'followup', parent_output_id: outputId });
    expect(existsSync(resolveOutputPath(dataDir, second!.path)!)).toBe(true);

    const history = (await app.inject({ url: runHistoryApiPath(runId) })).json<RunHistory>();
    expect(history.turns.map((t) => [t.ordinal, t.status, t.text])).toEqual([
      [0, 'done', null],
      [1, 'done', 'Make it pink.'],
    ]);
    expect(history.followUps).toEqual([]);
    expect(history.latestOutputId).toBe(second!.id);
    expect(history.blocked).toBeNull();
    // Still flagged, so the follow-up's output stays out of the scoring queue too.
    expect(scorableOutputIds(db)).not.toContain(second!.id);
  });

  it('takes a follow-up after a restart, when the fake thread is no longer in memory', async () => {
    const { runId, outputId } = await launchOne(fakeRunner());
    expect((await post(followUpApiPath(outputId), { text: 'Bigger.' })).statusCode).toBe(201);

    // A new runner, as after `npm run dev` restarted the server on a file change.
    const restarted = fakeRunner();
    expect(restarted.adapter.threads.size).toBe(0);
    expect(await restarted.tick('fake-notebook')).toBe('ran');
    expect(outputsOf(runId).map((o) => o.round)).toEqual([0, 1]);
    const thread = [...restarted.adapter.threads.values()][0]!;
    expect(thread.runId).toBe(runId);
    expect(thread.turns.map((t) => t.ordinal)).toEqual([0, 1]);
  });

  it('waits at the limit gate like any turn', async () => {
    // A gate that admits no turn job: the follow-up must stay queued (TURN_JOB_KINDS has `followup`).
    const { outputId } = await launchOne(fakeRunner());
    expect((await post(followUpApiPath(outputId), { text: 'Pink.' })).statusCode).toBe(201);
    const asked: string[] = [];
    queue = createJobQueue({
      db,
      now,
      admission: {
        begin: () => (kind) => {
          asked.push(kind);
          return { admit: false };
        },
      },
    });
    const gated = fakeRunner();
    expect(await gated.tick('fake-notebook')).toBe('idle');
    expect(asked).toEqual(['followup']);
    const job = db
      .prepare<[], { status: string }>(`SELECT status FROM job WHERE kind = 'followup'`)
      .get()!;
    expect(job.status).toBe('queued');
  });
});
