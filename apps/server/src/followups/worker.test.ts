import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ulid } from 'ulid';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TargetCapability } from '@artscii/shared/launcher';
import { harness, type Harness } from '../../../../runner/test/harness.ts';
import { runFolder } from '../../../../runner/src/t3cli/runner-root.ts';
import type { Db } from '../db/database.ts';
import { createJobQueue, type JobQueue } from '../jobs/queue.ts';
import { migratedTestDb } from '../jobs/test-helpers.ts';
import { createT3Runner, recordHostHealth, seedTargets } from '../launcher/t3cli.ts';
import { resolveOutputPath } from '../outputs/storage.ts';
import { importPrompts } from '../prompts/import.ts';
import { collectManualAnswer } from '../runs/collect.ts';
import { findPromptVersion } from '../runs/prompt-version.ts';
import { createFollowUpStore } from './store.ts';

const DOC = '<!DOCTYPE html>\n<html><body>tulip</body></html>\n';
const PINK = '<!DOCTYPE html>\n<html><body>pink tulip</body></html>\n';
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

const CAP: TargetCapability = {
  hostId: 'notebook',
  providerInstanceId: 'claudeAgent_claude_3',
  harness: 'claudeAgent',
  authKind: 'subscription',
  accountKey: 'a'.repeat(64),
  label: 'Claude-3',
  models: [{ slug: 'claude-haiku-5-5', family: 'claude', isDefault: true }],
  refusedModels: [],
  options: [],
};

// Every tick spawns the fake `t3` CLI as a real Node process.
describe('follow-ups through the T3 runner', { timeout: 30_000 }, () => {
  let db: Db;
  let dataDir: string;
  let cleanup: () => void;
  let h: Harness;
  let queue: JobQueue;

  beforeEach(() => {
    ({ db, dataDir, cleanup } = migratedTestDb('artscii-followup-worker-'));
    importPrompts(db);
    h = harness();
    queue = createJobQueue({ db, now: h.clock.now });
  });
  afterEach(() => {
    cleanup();
    h.cleanup();
  });

  const runner = (overrides: Partial<Parameters<Harness['adapter']>[0]> = {}) =>
    createT3Runner({
      db,
      dataDir,
      maxOutputBytes: 1 << 20,
      queue,
      adapter: h.adapter({ fenced: collectManualAnswer, ...overrides }),
      log: silent,
      now: h.clock.now,
      sleep: h.clock.sleep,
    });

  /** A T3 run whose first turn ran through the runner: done, output stored, thread archived. */
  async function finishedRun(r: ReturnType<typeof runner>) {
    recordHostHealth(db, {
      hostId: 'notebook',
      ok: true,
      t3Version: 'v',
      checkedAt: h.clock.now().toISOString(),
      problem: null,
    });
    seedTargets(db, 'notebook', [CAP], h.clock.now);
    const target = db
      .prepare<[], { id: string }>(
        `SELECT id FROM target WHERE provider_instance_id = 'claudeAgent_claude_3'`,
      )
      .get()!;
    const pv = findPromptVersion(db, 'tulip-bloom', 1)!;
    const runId = ulid();
    const batchId = ulid();
    const at = h.clock.now().toISOString();
    db.prepare(`INSERT INTO batch (id, created_at, settings_json) VALUES (?, ?, '{}')`).run(
      batchId,
      at,
    );
    db.prepare(
      `INSERT INTO run (id, batch_id, prompt_version_id, target_id, purpose, mode, web_allowed, subagents_allowed,
                        composed_sha256, status, created_at)
       VALUES (?, ?, ?, ?, 'generate', 'agentic', 0, 0, ?, 'queued', ?)`,
    ).run(runId, batchId, pv.id, target.id, 'f'.repeat(64), at);
    queue.enqueueRun({
      runId,
      hostId: 'notebook',
      prompt: { slug: 'tulip-bloom', version: 1 },
      mode: 'agentic',
      message: 'Make a tulip.',
      target: {
        providerInstanceId: 'claudeAgent_claude_3',
        model: 'claude-haiku-5-5',
        options: {},
      },
      threadId: null,
      threadLink: null,
    });
    h.state((s) => (s.nextScript = { runningPolls: 1, files: { 'index.html': DOC } }));
    expect(await r.tick()).toMatchObject({ kind: 'job', outcome: { kind: 'completed' } });
    const outputId = db
      .prepare<[string], { id: string }>('SELECT id FROM output WHERE run_id = ?')
      .get(runId)!.id;
    return { runId, outputId };
  }

  const store = () => createFollowUpStore({ db, dataDir, now: h.clock.now });
  const runRow = (runId: string) =>
    db
      .prepare<[string], { status: string; t3_archive: string | null }>(
        'SELECT status, t3_archive FROM run WHERE id = ?',
      )
      .get(runId)!;

  it('sends the follow-up, stores the new output one round up, linked to its parent, and archives again', async () => {
    const r = runner();
    const { runId, outputId } = await finishedRun(r);
    const queued = store().queue(queue, outputId, 'Make it pink.');
    h.state((s) => (s.nextScript = { runningPolls: 2, files: { 'index.html': PINK } }));

    const result = await r.tick();

    expect(result).toMatchObject({ kind: 'followup', runId, outcome: { kind: 'completed' } });
    expect(queue.get(queued.jobId)?.status).toBe('done');
    const turn = db
      .prepare(
        'SELECT kind, status, followup_text, t3_run_id FROM turn WHERE run_id = ? AND ordinal = 1',
      )
      .get(runId) as { kind: string; status: string; followup_text: string; t3_run_id: string };
    expect(turn).toMatchObject({
      kind: 'followup',
      status: 'done',
      followup_text: 'Make it pink.',
    });
    expect(turn.t3_run_id).toContain(':ordinal:2');
    const out = db
      .prepare<
        [string],
        { id: string; source: string; round: number; parent_output_id: string; path: string }
      >(
        'SELECT id, source, round, parent_output_id, path FROM output WHERE run_id = ? AND round = 1',
      )
      .get(runId)!;
    expect(out).toMatchObject({ source: 'followup', round: 1, parent_output_id: outputId });
    expect(readFileSync(resolveOutputPath(dataDir, out.path)!, 'utf8')).toBe(PINK);
    // The parent's own file is untouched, and the run keeps the status of its first turn.
    const parentPath = db
      .prepare<[string], { path: string }>('SELECT path FROM output WHERE id = ?')
      .get(outputId)!;
    expect(readFileSync(resolveOutputPath(dataDir, parentPath.path)!, 'utf8')).toBe(DOC);
    expect(runRow(runId)).toEqual({ status: 'done', t3_archive: 'archived' });
    expect(h.mcp.calls.map((c) => c.tool)).toEqual(['archive', 'unarchive', 'archive']);
    // The message went to the run's own thread on stdin, never with the parent's source in it.
    const send = h.state().calls.find((c) => c.args[1] === 'send')!;
    expect(send.stdin).toMatch(/^Make it pink\./);
    expect(send.stdin).not.toContain('<html>');

    const history = store().history(runId);
    expect(history.turns.map((t) => t.output?.round)).toEqual([0, 1]);
    expect(history.latestOutputId).toBe(out.id);
    expect(history.followUps).toEqual([]);
  });

  it('stages the parent in the run folder before the send', async () => {
    const r = runner();
    const { runId, outputId } = await finishedRun(r);
    store().queue(queue, outputId, 'Make it pink.');
    // The agent "writes" nothing: the folder then still holds the staged parent, and no answer is taken from it.
    h.state((s) => (s.nextScript = { runningPolls: 0, reply: 'No change.' }));
    await r.tick();
    expect(readFileSync(path.join(runFolder(h.root, runId), 'index.html'), 'utf8')).toBe(DOC);
    const turn = db
      .prepare('SELECT status, error FROM turn WHERE run_id = ? AND ordinal = 1')
      .get(runId) as { status: string; error: string };
    expect(turn.status).toBe('failed');
    expect(turn.error).toMatch(/^no-html/);
    expect(db.prepare('SELECT count(*) AS n FROM output WHERE run_id = ?').get(runId)).toEqual({
      n: 1,
    });
    expect(runRow(runId).status).toBe('done');
  });

  it('fails a follow-up that cannot reach an archived thread without /mcp, and stores no turn', async () => {
    const r = runner({ mcp: null });
    const { runId, outputId } = await finishedRun(r);
    const queued = store().queue(queue, outputId, 'Make it pink.');
    h.state((s) => (s.threads[0]!.thread.archived = true));

    const result = await r.tick();

    expect(result).toMatchObject({ kind: 'followup', outcome: { kind: 'failed' } });
    expect(queue.get(queued.jobId)).toMatchObject({ status: 'failed', attempts: 1 });
    expect(h.state().calls.filter((c) => c.args[1] === 'send')).toHaveLength(0);
    expect(db.prepare('SELECT count(*) AS n FROM turn WHERE run_id = ?').get(runId)).toEqual({
      n: 1,
    });
    const history = store().history(runId);
    expect(history.followUps).toMatchObject([
      { ordinal: 1, status: 'failed', error: expect.stringMatching(/is archived/) },
    ]);
    expect(history.blocked).toBeNull();
    expect(runRow(runId).status).toBe('done');
  });
});
