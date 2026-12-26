import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BATCHES_PATH,
  BOARD_PATH,
  startAnywayPath,
  type BoardRun,
  type BoardSnapshot,
  type LaunchCreated,
  type LaunchRequest,
} from '@artscii/shared/batches';
import type { StartAnywaySet } from '@artscii/shared/limits';
import { STATE_CHANGE_HEADERS } from '@artscii/shared/security';
import { buildApp, registeredRoutes } from '../app.ts';
import { buildFullApp, makeToken, signIn } from '../auth/test-helpers.ts';
import { createLauncherDirectory } from '../batches/directory.ts';
import {
  createFakeRunner,
  fakeAccountLabels,
  fakeHosts,
  type FakeRunner,
} from '../batches/fake-runner.ts';
import { batchRoutes } from '../batches/routes.ts';
import type { Db } from '../db/database.ts';
import { createJobQueue } from '../jobs/queue.ts';
import { migratedTestDb } from '../jobs/test-helpers.ts';
import { createFakeAdapter } from '../launcher/fake-adapter.ts';
import { importPrompts } from '../prompts/import.ts';
import { createLimitGate } from './gate.ts';

// "Start anyway" through the route, with the gate wired as index.ts wires it and the fake runner's canned
// readings rebased to now: on fake-studio Claude 2 is STALE and Claude 4 OK; on fake-notebook Claude 3 is SAVE.
let db: Db;
let cleanup: () => void;
let app: FastifyInstance;
let runner: FakeRunner;
let clock: number;
const now = () => new Date(clock);

beforeEach(async () => {
  let dataDir: string;
  ({ db, dataDir, cleanup } = migratedTestDb('artscii-start-anyway-'));
  importPrompts(db);
  clock = Date.parse('2026-11-27T10:00:00.000Z');
  const limits = createLimitGate({ db, now, fallbackLabels: fakeAccountLabels() });
  const queue = createJobQueue({ db, now, admission: limits });
  const directory = createLauncherDirectory({
    db,
    now,
    limitFor: (h, i, k) => limits.limitFor(h, i, k),
  });
  const adapter = createFakeAdapter({ hosts: fakeHosts(), delayMs: 2000, now });
  runner = createFakeRunner({
    db,
    queue,
    directory,
    dataDir,
    maxOutputBytes: 2 * 1024 * 1024,
    adapter,
    now,
    sleep: async (ms: number) => {
      clock += ms;
    },
    pollMs: 1000,
  });
  app = buildApp();
  batchRoutes(app, { db, queue, directory, limits, fake: true, now });
  await runner.limits.reportNow();
});

afterEach(async () => {
  await app.close();
  cleanup();
});

const post = (url: string, headers: Record<string, string> = STATE_CHANGE_HEADERS) =>
  app.inject({ method: 'POST', url, headers, payload: {} });

async function launch(
  host: string,
  providerInstanceId: string,
  repeats: number,
): Promise<string[]> {
  const request: LaunchRequest = {
    presetId: 'quick-look',
    override: { 'host.runs': host, 'run.repeats': repeats },
    prompts: [{ slug: 'tulip-bloom', version: 1 }],
    targets: [{ providerInstanceId, model: 'claude-opus-5-5' }],
    note: null,
    judge: false,
  };
  const res = await app.inject({
    method: 'POST',
    url: BATCHES_PATH,
    headers: STATE_CHANGE_HEADERS,
    payload: request,
  });
  expect(res.statusCode).toBe(201);
  return res.json<LaunchCreated>().runIds;
}

async function boardRun(runId: string): Promise<BoardRun> {
  const board = (await app.inject({ url: BOARD_PATH })).json<BoardSnapshot>();
  return board.batches.flatMap((b) => b.runs).find((r) => r.id === runId)!;
}

describe('POST start-anyway', () => {
  it('starts one STALE run at the next claim and marks it, while the other run of the account waits', async () => {
    const [first, second] = await launch('fake-studio', 'claudeAgent_claude_3', 2);
    expect((await boardRun(first!)).wait).toMatchObject({ kind: 'limit', state: 'STALE' });

    const res = await post(startAnywayPath(first!));
    expect(res.statusCode).toBe(201);
    expect(res.json<StartAnywaySet>()).toEqual({ setAt: now().toISOString(), state: 'STALE' });
    let run = await boardRun(first!);
    expect(run.startAnyway).toEqual({ setAt: now().toISOString(), state: 'STALE' });
    expect(run.wait).toBeNull();
    expect(run.startedOverLimit).toBeNull();
    expect(db.prepare('SELECT set_by FROM job_limit_override').get()).toEqual({ set_by: 'local' });

    expect(await runner.tick('fake-studio')).toBe('ran');
    expect(await runner.tick('fake-studio')).toBe('idle');
    run = await boardRun(first!);
    expect(run.status).toBe('done');
    expect(run.startAnyway).toBeNull();
    expect(run.startedOverLimit).toMatchObject({ state: 'STALE', accountLabel: 'Claude 2' });
    const other = await boardRun(second!);
    expect(other).toMatchObject({ status: 'queued', startAnyway: null, startedOverLimit: null });
    expect(other.wait).toMatchObject({ kind: 'limit', state: 'STALE' });
    // No global threshold moved.
    expect(db.prepare('SELECT count(*) AS n FROM setting').get()).toEqual({ n: 0 });
  });

  it('refuses a second press while the first waits for its claim', async () => {
    const [run] = await launch('fake-studio', 'claudeAgent_claude_3', 1);
    expect((await post(startAnywayPath(run!))).statusCode).toBe(201);
    const again = await post(startAnywayPath(run!));
    expect(again.statusCode).toBe(409);
    expect(again.json<{ error: string }>().error).toBe(
      'Start anyway is already set for this run; it starts at the next claim.',
    );
  });

  it('refuses a run held in SAVE, and says why', async () => {
    const [run] = await launch('fake-notebook', 'claudeAgent_claude_2', 1);
    const res = await post(startAnywayPath(run!));
    expect(res.statusCode).toBe(409);
    expect(res.json<{ error: string }>().error).toMatch(/^Claude 3 is in SAVE, which Start anyway/);
    expect(db.prepare('SELECT count(*) AS n FROM job_limit_override').get()).toEqual({ n: 0 });
  });

  it('refuses a run the gate does not hold, and one held by max_parallel', async () => {
    const ids = await launch('fake-studio', 'claudeAgent', 2);
    // Claude 4 is OK: one run starts at once, the other waits for Claude 4's one slot. Which is which follows the job ids, two
    // ULIDs from the same millisecond whose order is random, so ask the board instead of assuming launch order.
    const runs = await Promise.all(ids.map((id) => boardRun(id)));
    const a = runs.find((r) => r.wait === null)?.id;
    const b = runs.find((r) => r.wait !== null)?.id;
    const free = await post(startAnywayPath(a!));
    expect(free.statusCode).toBe(409);
    expect(free.json<{ error: string }>().error).toBe(
      'The limit gate does not hold this run; it starts as soon as a runner is free.',
    );
    expect((await boardRun(b!)).wait).toMatchObject({ kind: 'parallel' });
    const slot = await post(startAnywayPath(b!));
    expect(slot.statusCode).toBe(409);
    expect(slot.json<{ error: string }>().error).toMatch(/free slot on Claude 4.*max parallel/);
  });

  it('refuses a run that is not queued, and one that does not exist', async () => {
    const [run] = await launch('fake-studio', 'claudeAgent', 1);
    expect(await runner.tick('fake-studio')).toBe('ran');
    const done = await post(startAnywayPath(run!));
    expect(done.statusCode).toBe(409);
    expect(done.json<{ error: string }>().error).toMatch(/not queued any more/);
    expect((await post(startAnywayPath('01NOPE'))).statusCode).toBe(404);
  });

  it('needs the state-change header', async () => {
    const [run] = await launch('fake-studio', 'claudeAgent_claude_3', 1);
    const res = await post(startAnywayPath(run!), {});
    expect(res.statusCode).toBe(403);
    expect(db.prepare('SELECT count(*) AS n FROM job_limit_override').get()).toEqual({ n: 0 });
  });
});

describe('POST start-anyway with sign-in on', () => {
  it('is a ui route: refused without a session, answered with one', async () => {
    const full = buildFullApp({ host: '0.0.0.0' });
    try {
      await full.app.ready();
      const route = registeredRoutes(full.app).find(
        (r) => r.method === 'POST' && r.url === `${BOARD_PATH}/runs/:runId/start-anyway`,
      );
      expect(route?.auth).toBe('ui');
      const url = startAnywayPath('01NOPE');
      const bare = await full.app.inject({
        method: 'POST',
        url,
        headers: STATE_CHANGE_HEADERS,
        payload: {},
      });
      expect(bare.statusCode).toBe(401);
      const cookie = await signIn(full.app, makeToken(full.store, { kind: 'ui', label: 'test' }));
      const signed = await full.app.inject({
        method: 'POST',
        url,
        headers: { ...STATE_CHANGE_HEADERS, cookie },
        payload: {},
      });
      expect(signed.statusCode).toBe(404);
    } finally {
      await full.cleanup();
    }
  });
});
