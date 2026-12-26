// With the fake launcher, `POST /api/judges/runs` ends in a stored AI score without T3 and without a
// real limit; the fake runner stages the judge's inputs through the job's signed URLs like a real runner; and the
// run board shows judge runs with their job, wait reason, score and archive state.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BOARD_PATH, type BoardRun, type BoardSnapshot } from '@artscii/shared/batches';
import {
  JUDGE_RUNS_PATH,
  SOURCE_INPUT,
  outputJudgeRunsPath,
  type JudgeRunView,
} from '@artscii/shared/judges';
import { STATE_CHANGE_HEADERS } from '@artscii/shared/security';
import { buildApp } from '../app.ts';
import type { Db } from '../db/database.ts';
import { createJobQueue, type JobQueue } from '../jobs/queue.ts';
import { migratedTestDb } from '../jobs/test-helpers.ts';
import { judgePieceId } from '../judges/brief.ts';
import { judgeRoutes } from '../judges/routes.ts';
import { RESPONSE_FILE, judgeRunDir } from '../judges/store.ts';
import { seedJudgeable, type Judgeable } from '../judges/test-helpers.ts';
import { createFakeAdapter, type FakeAdapter } from '../launcher/fake-adapter.ts';
import { createLimitGate } from '../limits/gate.ts';
import { recordLimits } from '../limits/store.ts';
import { FAKE_RUN_FLAG_REASON, countedRun, countedScore } from '../runs/counted.ts';
import { saveGlobalSettings } from '../settings/service.ts';
import { LATEST_JOBS_SQL } from './board.ts';
import { createLauncherDirectory } from './directory.ts';
import { FAKE_JUDGE_COMMENT, FAKE_OFF_SCHEMA_JUDGE_HOST } from './fake-judge.ts';
import {
  FAKE_RUNNER_DIR,
  createFakeRunner,
  fakeAccountLabels,
  fakeHosts,
  type FakeRunner,
} from './fake-runner.ts';
import { batchRoutes } from './routes.ts';

let db: Db;
let cleanup: () => void;
let dataDir: string;
let app: FastifyInstance;
let queue: JobQueue;
let adapter: FakeAdapter;
let runner: FakeRunner;
let clock: number;
const now = () => new Date(clock);

beforeEach(() => {
  ({ db, dataDir, cleanup } = migratedTestDb('artscii-fake-judge-'));
  clock = Date.parse('2026-12-02T10:00:00.000Z');
  // As in index.ts: every claim passes the limit gate, which knows the canned accounts by their labels.
  const limits = createLimitGate({ db, fallbackLabels: fakeAccountLabels(), now });
  queue = createJobQueue({ db, admission: limits, now });
  const directory = createLauncherDirectory({ db, now });
  adapter = createFakeAdapter({ hosts: fakeHosts(), delayMs: 2000, now });
  runner = createFakeRunner({
    db,
    queue,
    directory,
    dataDir,
    maxOutputBytes: 1024 * 1024,
    adapter,
    now,
    // A sleep that moves the clock, so a fake turn ends without waiting.
    sleep: async (ms) => {
      clock += ms;
    },
    pollMs: 1000,
  });
  app = buildApp();
  batchRoutes(app, { db, queue, directory, limits, fake: true, now });
  judgeRoutes(app, { db, dataDir, queue, directory, now });
});

afterEach(async () => {
  runner.stop();
  await app.close();
  cleanup();
});

const post = (url: string, payload: unknown) =>
  app.inject({ method: 'POST', url, headers: STATE_CHANGE_HEADERS, payload: payload as object });

/** Judges on `hostId` with the default panel: member 0 is Opus on Claude 1 or Claude 2, member 1 Gemini on Antigravity. */
async function queueJudge(out: Judgeable, hostId: string, member = 0) {
  saveGlobalSettings(db, { values: { 'host.judges': hostId } });
  const res = await post(JUDGE_RUNS_PATH, { outputId: out.outputId, member });
  expect(res.statusCode, res.body).toBe(201);
  return res.json<{ runId: string; jobId: string }>();
}

async function boardRun(runId: string): Promise<BoardRun> {
  const board = (await app.inject({ url: BOARD_PATH })).json<BoardSnapshot>();
  const run = board.batches.flatMap((b) => b.runs).find((r) => r.id === runId);
  if (!run) throw new Error(`run ${runId} is not on the board`);
  return run;
}

const runRow = (runId: string) =>
  db
    .prepare<
      [string],
      { status: string; error: string | null; flag_reason: string | null; host_id: string }
    >(
      `SELECT r.status, r.error, r.flag_reason, t.host_id FROM run r JOIN target t ON t.id = r.target_id
       WHERE r.id = ?`,
    )
    .get(runId)!;

describe('the fake launcher answers judge jobs', () => {
  it('queues, stages, answers and scores, blind, flagged and on a fake host only', async () => {
    const out = seedJudgeable(db, queue, dataDir);
    const { runId, jobId } = await queueJudge(out, 'fake-studio');
    expect(await runner.tick('fake-studio')).toBe('ran');

    // A stored AI score, as the output's judge runs list it.
    const listed = (await app.inject({ url: outputJudgeRunsPath(out.outputId) })).json<{
      runs: JudgeRunView[];
    }>().runs;
    expect(listed).toMatchObject([
      { runId, status: 'done', error: null, judgeLabel: 'claude-opus-5-5 high on Claude 1' },
    ]);
    const overall = listed[0]!.overall;
    expect(overall).toBeGreaterThanOrEqual(0);
    const score = db
      .prepare<[string], { output_id: string; blind: number; comment: string; overall: number }>(
        'SELECT output_id, blind, comment, overall FROM score WHERE judge_run_id = ?',
      )
      .get(runId)!;
    expect(score).toEqual({
      output_id: out.outputId,
      blind: 1,
      comment: FAKE_JUDGE_COMMENT,
      overall,
    });

    // No limit spent: the judge ran on a fake host's in-memory thread, and its run is flagged like every fake run.
    expect(runRow(runId)).toMatchObject({
      status: 'done',
      host_id: 'fake-studio',
      flag_reason: FAKE_RUN_FLAG_REASON,
    });
    expect(
      db.prepare(`SELECT 1 FROM run r WHERE r.id = ? AND ${countedRun('r')}`).get(runId),
    ).toBeUndefined();
    // Its score row sits on a counted output, so only countedScore() keeps it out of every score read.
    expect(
      db
        .prepare(`SELECT 1 FROM score s WHERE s.judge_run_id = ? AND ${countedScore('s')}`)
        .get(runId),
    ).toBeUndefined();
    expect(adapter.calls.filter((c) => c.method === 'start')).toHaveLength(1);
    expect(queue.get(jobId)).toMatchObject({ status: 'done', attempts: 1 });

    // Staged like a real runner stages: every input the job names, under its fixed name, nothing else.
    const folder = path.join(dataDir, FAKE_RUNNER_DIR, 'runs', runId);
    expect(readdirSync(folder).sort()).toEqual([
      'contact-sheet.png',
      'metrics.json',
      'source.untrusted.txt',
      'still-01s.png',
      'still-05s.png',
    ]);
    // The answer echoed the brief's piece id, and the server accepted it.
    const response = JSON.parse(
      readFileSync(path.join(judgeRunDir(dataDir, runId), RESPONSE_FILE), 'utf8'),
    ) as {
      valid: boolean;
      reply: string;
    };
    expect(response.valid).toBe(true);
    expect(response.reply).toContain(`"pieceId": "${judgePieceId(runId)}"`);

    // Blind: neither the brief, nor a staged file, nor the answer names the judged output, its run, model or host.
    const payload = db
      .prepare<[string], { payload_json: string }>('SELECT payload_json FROM job WHERE id = ?')
      .get(jobId)!.payload_json;
    const brief = (JSON.parse(payload) as { message: string }).message;
    const judged = db
      .prepare<[string], { target_id: string; model: string; label: string }>(
        'SELECT r.target_id, t.model, t.label FROM run r JOIN target t ON t.id = r.target_id WHERE r.id = ?',
      )
      .get(out.runId)!;
    const seen = [
      brief,
      response.reply,
      ...readdirSync(folder).map((f) => readFileSync(path.join(folder, f), 'latin1')),
    ];
    for (const text of seen) {
      for (const leak of [
        out.outputId,
        out.runId,
        judged.target_id,
        // "model under test <target id>"; the brief says "the model under test" itself.
        judged.model,
        judged.label,
        'capture-host-7',
      ]) {
        expect(text).not.toContain(leak);
      }
    }

    // The board labels the judge run and shows its job, the judged output and the score.
    const run = await boardRun(runId);
    expect(run).toMatchObject({
      purpose: 'judge',
      status: 'done',
      hostId: 'fake-studio',
      job: { status: 'done', attempts: 1 },
      judge: { outputId: out.outputId, overall },
    });
    expect(run.threadLink).toMatch(/^fake:\/\/thread\//);
  });

  it(`answers off the schema on ${FAKE_OFF_SCHEMA_JUDGE_HOST}: the judge run fails with why, and no score`, async () => {
    const out = seedJudgeable(db, queue, dataDir);
    // Member 1 (Gemini on Antigravity): the default member 0 names Claude 1 and Claude 2, which are not on fake-notebook.
    const { runId, jobId } = await queueJudge(out, FAKE_OFF_SCHEMA_JUDGE_HOST, 1);
    expect(await runner.tick(FAKE_OFF_SCHEMA_JUDGE_HOST)).toBe('ran');

    const row = runRow(runId);
    expect(row.status).toBe('failed');
    expect(row.error).toMatch(/score/i);
    expect(db.prepare('SELECT 1 FROM score WHERE judge_run_id = ?').get(runId)).toBeUndefined();
    const response = JSON.parse(
      readFileSync(path.join(judgeRunDir(dataDir, runId), RESPONSE_FILE), 'utf8'),
    ) as {
      valid: boolean;
      error: string;
    };
    expect(response).toMatchObject({ valid: false, error: row.error });
    // The job itself is done: asking again would spend another turn on the same mistake (ADR 0019).
    expect(queue.get(jobId)?.status).toBe('done');

    const run = await boardRun(runId);
    expect(run).toMatchObject({
      purpose: 'judge',
      status: 'failed',
      error: row.error,
      job: { status: 'done' },
      judge: { outputId: out.outputId, overall: null },
    });
  });

  it('fetches every input through its signed URL: a changed input fails the judge run before any thread starts', async () => {
    const out = seedJudgeable(db, queue, dataDir);
    const { runId, jobId } = await queueJudge(out, 'fake-studio');
    writeFileSync(path.join(judgeRunDir(dataDir, runId), SOURCE_INPUT), 'not what was queued');
    expect(await runner.tick('fake-studio')).toBe('ran');

    expect(queue.get(jobId)).toMatchObject({ status: 'failed' });
    expect(queue.get(jobId)?.error).toContain('changed since the judge run was queued');
    expect(runRow(runId)).toMatchObject({ status: 'failed', flag_reason: FAKE_RUN_FLAG_REASON });
    expect(adapter.calls.some((c) => c.method === 'start')).toBe(false);
    expect((await boardRun(runId)).job).toMatchObject({ status: 'failed', attempts: 1 });
  });
});

describe('the run board and judge runs', () => {
  it('shows a queued judge run with the limit gate’s wait reason', async () => {
    const out = seedJudgeable(db, queue, dataDir);
    // Claude 1 on fake-studio at 95 % of its 5 h window: SAVE, so the gate holds the judge turn.
    recordLimits(
      db,
      'fake-studio',
      [
        {
          hostId: 'fake-studio',
          accountKey: 'fake-acct-1',
          providerInstanceIds: ['claudeAgent_claude_5'],
          checkedAt: now().toISOString(),
          fiveHour: { usedPercent: 95, resetsAt: new Date(clock + 3_600_000).toISOString() },
          week: { usedPercent: 20, resetsAt: new Date(clock + 86_400_000).toISOString() },
          unavailable: null,
        },
      ],
      now(),
    );
    const { runId } = await queueJudge(out, 'fake-studio');
    expect(await runner.tick('fake-studio')).toBe('idle');

    const run = await boardRun(runId);
    expect(run).toMatchObject({
      purpose: 'judge',
      status: 'queued',
      job: { status: 'queued', attempts: 0 },
      judge: { outputId: out.outputId, overall: null },
    });
    expect(run.wait).toMatchObject({ kind: 'limit', accountLabel: 'Claude 1', state: 'SAVE' });
  });

  it('lists a judge run whose thread waits to be archived, with its link', async () => {
    const out = seedJudgeable(db, queue, dataDir);
    const { runId } = await queueJudge(out, 'fake-studio');
    // As a real runner leaves a judge run whose thread it could not archive: counted, done, pending.
    db.prepare(
      `UPDATE run SET status = 'done', t3_thread_id = 'th-judge', t3_thread_link = 'https://t3.example/th-judge',
              t3_archive = 'pending', t3_archive_detail = 'no /mcp sign-in on fake-studio' WHERE id = ?`,
    ).run(runId);

    const board = (await app.inject({ url: BOARD_PATH })).json<BoardSnapshot>();
    expect(board.archivePending).toEqual([
      expect.objectContaining({
        runId,
        purpose: 'judge',
        threadLink: 'https://t3.example/th-judge',
        detail: 'no /mcp sign-in on fake-studio',
      }),
    ]);
  });

  it('finds the latest jobs through the run and judge indexes, not a table scan', () => {
    const plan = db
      .prepare<{ ids: string }, { detail: string }>(`EXPLAIN QUERY PLAN ${LATEST_JOBS_SQL}`)
      .all({ ids: '[]' })
      .map((r) => r.detail)
      .join('\n');
    expect(plan).toContain('USING INDEX job_run');
    expect(plan).toContain('USING INDEX job_judge');
    expect(plan).not.toMatch(/SCAN job\b/);
  });
});
