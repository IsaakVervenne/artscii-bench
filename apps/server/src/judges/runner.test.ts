import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { harness, type Harness } from '../../../../runner/test/harness.ts';
import type { Db } from '../db/database.ts';
import { createJobQueue, type JobQueue } from '../jobs/queue.ts';
import { migratedTestDb } from '../jobs/test-helpers.ts';
import { createT3Runner, recordHostHealth } from '../launcher/t3cli.ts';
import { collectManualAnswer } from '../runs/collect.ts';
import { createBatch } from '../settings/service.ts';
import { judgePieceId } from './brief.ts';
import { createJudgeInputSigner } from './inputs.ts';
import { createJudgeStore } from './store.ts';
import { SOURCE_MARKER, resolvedJudge, seedJudgeable, validReply } from './test-helpers.ts';

const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const KEY = Buffer.alloc(32, 9);

// The whole judge path on the in-process runner with the fake `t3` CLI: claim, stage the inputs through the signed
// URLs, start the thread with the brief, poll, hand the reply to the server, archive. Never the real CLI.
describe('a judge run on the in-process T3 runner', { timeout: 30_000 }, () => {
  let db: Db;
  let dataDir: string;
  let cleanup: () => void;
  let h: Harness;
  let queue: JobQueue;

  beforeEach(() => {
    ({ db, dataDir, cleanup } = migratedTestDb('artscii-judges-'));
    h = harness();
    queue = createJobQueue({ db, now: h.clock.now });
    recordHostHealth(db, {
      hostId: 'notebook',
      ok: true,
      t3Version: 'v',
      checkedAt: h.clock.now().toISOString(),
      problem: null,
    });
  });
  afterEach(() => {
    cleanup();
    h.cleanup();
  });

  function queueJudge(outputId: string) {
    const store = createJudgeStore({
      db,
      dataDir,
      queue,
      signer: createJudgeInputSigner(KEY),
      now: h.clock.now,
    });
    return store.queueJudgeRun({
      outputId,
      judge: resolvedJudge({ hostId: 'notebook' }),
      batchId: createBatch(db, {}, h.clock.now()).id,
      timeoutMs: 10 * 60_000,
    });
  }

  const runner = () =>
    createT3Runner({
      db,
      dataDir,
      maxOutputBytes: 1 << 20,
      queue,
      adapter: h.adapter({ fenced: collectManualAnswer }),
      log: silent,
      now: h.clock.now,
      sleep: h.clock.sleep,
      judgeInputKey: KEY,
    });

  const run = (runId: string) =>
    db
      .prepare<[string], { status: string; error: string | null; t3_archive: string | null }>(
        'SELECT status, error, t3_archive FROM run WHERE id = ?',
      )
      .get(runId)!;

  it('stages the inputs, sends the brief without the source and stores the score', async () => {
    const out = seedJudgeable(db, queue, dataDir);
    const { runId, jobId } = queueJudge(out.outputId);
    h.state((s) => (s.nextScript = { runningPolls: 1, reply: validReply(judgePieceId(runId)) }));

    const result = await runner().tick();
    expect(result).toMatchObject({
      kind: 'judge',
      runId,
      outcome: { kind: 'completed' },
      verdict: { stored: 'scored' },
    });
    expect(queue.get(jobId)?.status).toBe('done');
    expect(run(runId)).toMatchObject({ status: 'done', error: null, t3_archive: 'archived' });
    expect(
      db
        .prepare('SELECT judge_run_id, same_family FROM score WHERE output_id = ?')
        .get(out.outputId),
    ).toEqual({ judge_run_id: runId, same_family: 1 });

    // The run folder holds the staged files under their fixed names; the source is the stripped one.
    const folder = path.join(h.root.runs, runId);
    expect(readdirSync(folder).sort()).toEqual([
      'contact-sheet.png',
      'metrics.json',
      'source.untrusted.txt',
      'still-01s.png',
      'still-05s.png',
    ]);
    const source = readFileSync(path.join(folder, 'source.untrusted.txt'), 'utf8');
    expect(source).toContain(SOURCE_MARKER);
    expect(source).not.toMatch(/claude|gemini/i);

    // What went to T3: the brief on stdin, with the effort option, and never the source.
    const start = h.state().calls.find((c) => c.args.includes('start'))!;
    expect(start.args).toEqual(expect.arrayContaining(['--option', 'effort=high']));
    expect(start.args.join(' ')).toContain(`ArtSCII ${runId} judge@v1`);
    expect(start.stdin).toContain('`source.untrusted.txt`');
    expect(start.stdin).not.toContain(SOURCE_MARKER);
    // Nor the output's id: a ULID starts with its save time.
    expect(start.stdin).not.toContain(out.outputId);
    expect(start.stdin).toContain(judgePieceId(runId));
    expect(h.mcp.calls.map((c) => c.tool)).toEqual(['archive']);
  });

  it('interrupts a judge turn after its own 10 minutes, not the agentic 30', async () => {
    const out = seedJudgeable(db, queue, dataDir);
    h.state((s) => (s.nextScript = { runningPolls: 1000 }));
    const { runId } = queueJudge(out.outputId);
    const started = h.clock.now().getTime();

    const result = await runner().tick();
    expect(result).toMatchObject({ kind: 'judge', outcome: { kind: 'failed' } });
    expect(run(runId).status).toBe('abandoned');
    expect(run(runId).error).toMatch(/no answer within 10 min/);
    expect(h.clock.now().getTime() - started).toBeLessThan(15 * 60_000);
    expect(h.mcp.calls.map((c) => c.tool)).toEqual(['interrupt', 'archive']);
    expect(db.prepare('SELECT count(*) AS n FROM score').get()).toEqual({ n: 0 });
  });
});
