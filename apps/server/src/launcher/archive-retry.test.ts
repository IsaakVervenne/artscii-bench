import { ulid } from 'ulid';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JOB_LEASE_MS, type TargetCapability } from '@artscii/shared/launcher';
import { harness, type Harness } from '../../../../runner/test/harness.ts';
import type { Db } from '../db/database.ts';
import { createJobQueue, type JobQueue } from '../jobs/queue.ts';
import { migratedTestDb } from '../jobs/test-helpers.ts';
import { importPrompts } from '../prompts/import.ts';
import { collectManualAnswer } from '../runs/collect.ts';
import { findPromptVersion } from '../runs/prompt-version.ts';
import { ARCHIVE_RETRY_EVERY_MS, createArchiveRetry } from './archive-retry.ts';
import { createT3Runner, recordHostHealth, seedTargets } from './t3cli.ts';

const DOC = '<!DOCTYPE html>\n<html><body>tulip</body></html>\n';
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

// Every test spawns the fake `t3` CLI as a real Node process; the fake /mcp records what was archived.
describe('retrying archive-pending run threads', { timeout: 30_000 }, () => {
  let db: Db;
  let dataDir: string;
  let cleanup: () => void;
  let h: Harness;
  let queue: JobQueue;

  beforeEach(() => {
    ({ db, dataDir, cleanup } = migratedTestDb('artscii-archive-retry-'));
    importPrompts(db);
    h = harness();
    queue = createJobQueue({ db, now: h.clock.now });
  });
  afterEach(() => {
    cleanup();
    h.cleanup();
  });

  const count = (sql: string, ...args: unknown[]) =>
    (db.prepare(sql).get(...args) as { n: number }).n;
  const starts = () => h.state().calls.filter((c) => c.args[1] === 'start').length;
  const sends = () => h.state().calls.filter((c) => c.args[1] === 'send').length;

  const run = (runId: string) =>
    db
      .prepare<
        [string],
        {
          status: string;
          t3_thread_id: string | null;
          t3_archive: string | null;
          t3_archive_detail: string | null;
        }
      >('SELECT status, t3_thread_id, t3_archive, t3_archive_detail FROM run WHERE id = ?')
      .get(runId)!;

  /** A queued T3 run on the seeded claude_3 target of notebook, its job for `jobHost`. */
  function queuedRun(jobHost = 'notebook'): { runId: string; jobId: string } {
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
    const jobId = queue.enqueueRun({
      runId,
      hostId: jobHost,
      prompt: { slug: 'tulip-bloom', version: 1 },
      mode: 'agentic',
      message: 'Make a tulip.',
      target: {
        providerInstanceId: 'claudeAgent_claude_3',
        model: 'claude-haiku-5-5',
        options: { effort: 'low' },
      },
      threadId: null,
      threadLink: null,
    });
    // ULIDs within one millisecond are not ordered by creation; the pass orders by created_at first.
    h.clock.advance(1000);
    return { runId, jobId };
  }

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

  /** A run that ended `done` on a runner without /mcp, so its thread is archive pending. */
  async function pendingRun(): Promise<string> {
    h.state((s) => (s.nextScript = { runningPolls: 0, files: { 'index.html': DOC } }));
    const { runId } = queuedRun();
    await runner({ mcp: null }).tick();
    expect(run(runId)).toMatchObject({ status: 'done', t3_archive: 'pending' });
    return runId;
  }

  it('archives a thread a runner without /mcp left pending, and starts no run or thread', async () => {
    const runId = await pendingRun();
    expect(h.mcp.calls).toEqual([]);

    const result = await runner().tick();
    expect(result.kind).toBe('idle');
    expect(run(runId)).toMatchObject({ t3_archive: 'archived', t3_archive_detail: null });
    expect(h.mcp.calls).toEqual([{ tool: 'archive', threadId: run(runId).t3_thread_id }]);
    expect(h.state().threads[0]!.thread.archived).toBe(true);
    expect([starts(), sends()]).toEqual([1, 0]);
    expect(count('SELECT count(*) AS n FROM run')).toBe(1);
    expect(count('SELECT count(*) AS n FROM job')).toBe(1);
    expect(count('SELECT count(*) AS n FROM turn')).toBe(1);
  });

  it('archives a thread the lease sweep left pending', async () => {
    h.state((s) => (s.nextScript = { runningPolls: 0, files: { 'index.html': DOC } }));
    queue = createJobQueue({ db, now: h.clock.now, maxAttempts: 1 });
    const { runId, jobId } = queuedRun();
    // A runner that started the thread and died: only the sweep ends the run.
    const job = queue.claimRun('dead-runner', 'notebook')!;
    const handle = await h.adapter({ fenced: collectManualAnswer }).start(job);
    queue.reportThread(jobId, 'dead-runner', { threadId: handle.threadId!, threadLink: null });
    db.prepare(`UPDATE run SET status = 'running' WHERE id = ?`).run(runId);
    h.clock.advance(JOB_LEASE_MS);
    expect(queue.requeueExpired().failed).toEqual([jobId]);
    expect(run(runId)).toMatchObject({ status: 'failed', t3_archive: 'pending' });

    const result = await runner().archiveRetry.pass();
    expect(result).toEqual({ tried: 1, archived: 1, settled: 0, pending: 0 });
    expect(run(runId)).toMatchObject({ status: 'failed', t3_archive: 'archived' });
    expect(h.mcp.calls).toEqual([{ tool: 'archive', threadId: handle.threadId }]);
    expect([starts(), sends()]).toEqual([1, 0]);
  });

  it("touches only runs whose job is for the runner's own host", async () => {
    const { runId, jobId } = queuedRun('capture-host');
    db.prepare(`UPDATE job SET status = 'done' WHERE id = ?`).run(jobId);
    db.prepare(
      `UPDATE run SET status = 'done', t3_thread_id = 'mcp:on-capture-host', t3_archive = 'pending',
                      t3_archive_detail = 'not archived yet' WHERE id = ?`,
    ).run(runId);

    expect(await runner().archiveRetry.pass()).toMatchObject({ tried: 0 });
    expect(run(runId)).toMatchObject({
      t3_archive: 'pending',
      t3_archive_detail: 'not archived yet',
    });
    expect(h.state().calls).toEqual([]);

    // The runner on capture-host does take it (the fake T3 does not know the thread, so it is settled as gone).
    const other = await runner({ hostId: 'capture-host' }).archiveRetry.pass();
    expect(other).toMatchObject({ tried: 1, settled: 1 });
  });

  it('keeps a failed archive pending with the reason, and tries again on the next pass, not before', async () => {
    const runId = await pendingRun();
    h.mcp.failing.add('archive');
    h.mcp.failing.add('settle');
    const r = runner();
    await r.tick();
    expect(run(runId).t3_archive).toBe('pending');
    expect(run(runId).t3_archive_detail).toMatch(/archive refused.*settle refused/);
    expect(h.mcp.calls.map((c) => c.tool)).toEqual(['archive', 'settle']);

    // The next tick is within the interval: no new try.
    await r.tick();
    expect(h.mcp.calls).toHaveLength(2);

    h.mcp.failing.clear();
    h.clock.advance(ARCHIVE_RETRY_EVERY_MS);
    await r.tick();
    expect(run(runId)).toMatchObject({ t3_archive: 'archived', t3_archive_detail: null });
    expect(h.mcp.calls.map((c) => c.tool)).toEqual(['archive', 'settle', 'archive']);
  });

  it('settles a run whose thread T3 keeps reporting as gone, with the reason', async () => {
    const runId = await pendingRun();
    h.state((s) => (s.threads = []));
    expect(await runner().archiveRetry.pass()).toMatchObject({ tried: 1, settled: 1 });
    expect(run(runId).t3_archive).toBe('settled');
    expect(run(runId).t3_archive_detail).toMatch(/reports thread .* as gone, so there was nothing/);
    expect(h.mcp.calls).toEqual([]);
  });

  it('leaves a run alone while a follow-up job of it is open', async () => {
    const runId = await pendingRun();
    queue.enqueue('followup', { runId, hostId: 'notebook' });
    expect(await runner().archiveRetry.pass()).toMatchObject({ tried: 0 });
    expect(run(runId).t3_archive).toBe('pending');
    expect(h.mcp.calls).toEqual([]);
  });

  // A slot of this runner that drives a job of the run archives its thread itself, or sends a follow-up there.
  it('leaves a run alone while a slot of the runner holds it, and holds it while it retries', async () => {
    const runId = await pendingRun();
    const busy = createArchiveRetry({ db, adapter: h.adapter(), log: silent, hold: () => null });
    expect(await busy.pass()).toMatchObject({ tried: 0 });
    expect(h.mcp.calls).toEqual([]);

    const events: string[] = [];
    const free = createArchiveRetry({
      db,
      adapter: h.adapter(),
      log: silent,
      hold: (id) => {
        events.push(`hold ${id}`);
        return () => events.push(`release ${id} after ${h.mcp.calls.length} archive call(s)`);
      },
    });
    expect(await free.pass()).toMatchObject({ tried: 1, archived: 1 });
    expect(events).toEqual([`hold ${runId}`, `release ${runId} after 1 archive call(s)`]);
    expect(run(runId).t3_archive).toBe('archived');
  });

  it('does not overwrite a follow-up queued or an archive by hand stored while the pass ran', async () => {
    const ids = [await pendingRun(), await pendingRun()];
    const before = run(ids[0]!).t3_archive_detail;
    const adapter = h.adapter({ fenced: collectManualAnswer });
    // What the API can store between the pass's read and its write: the pass awaits T3 in between.
    const during: Record<string, () => void> = {
      [run(ids[0]!).t3_thread_id!]: () =>
        queue.enqueue('followup', { runId: ids[0]!, hostId: 'notebook' }),
      [run(ids[1]!).t3_thread_id!]: () =>
        db
          .prepare(
            `UPDATE run SET t3_archive = 'archived-by-hand', t3_archive_detail = NULL WHERE id = ?`,
          )
          .run(ids[1]!),
    };
    const retry = createArchiveRetry({
      db,
      adapter: Object.assign(Object.create(adapter) as typeof adapter, {
        retryArchive: async (threadId: string) => {
          during[threadId]!();
          return adapter.retryArchive(threadId);
        },
      }),
      log: silent,
      now: h.clock.now,
    });
    expect(await retry.pass()).toMatchObject({ tried: 2 });
    expect(run(ids[0]!)).toMatchObject({ t3_archive: 'pending', t3_archive_detail: before });
    expect(run(ids[1]!)).toMatchObject({ t3_archive: 'archived-by-hand' });
  });

  it("archives a flagged run's thread too", async () => {
    const runId = await pendingRun();
    db.prepare(
      `UPDATE run SET flagged_at = ?, flag_reason = 'entered by mistake' WHERE id = ?`,
    ).run(h.clock.now().toISOString(), runId);
    expect(await runner().archiveRetry.pass()).toMatchObject({ archived: 1 });
    expect(run(runId).t3_archive).toBe('archived');
  });

  it('tries nothing without /mcp and keeps the stored reason', async () => {
    const runId = await pendingRun();
    const before = run(runId).t3_archive_detail;
    const calls = h.state().calls.length;
    expect(await runner({ mcp: null }).archiveRetry.pass()).toMatchObject({ tried: 0 });
    expect(run(runId).t3_archive_detail).toBe(before);
    expect(h.state().calls).toHaveLength(calls);
  });

  it('tries at most a few threads per pass, least recently tried first', async () => {
    const ids = [await pendingRun(), await pendingRun(), await pendingRun()];
    h.mcp.failing.add('archive');
    h.mcp.failing.add('settle');
    const retry = createArchiveRetry({
      db,
      adapter: h.adapter({ fenced: collectManualAnswer }),
      log: silent,
      now: h.clock.now,
      perPass: 2,
    });
    const threadOf = (id: string) => run(id).t3_thread_id;
    const archived = () => h.mcp.calls.filter((c) => c.tool === 'archive').map((c) => c.threadId);

    await retry.pass();
    expect(archived()).toEqual([threadOf(ids[0]!), threadOf(ids[1]!)]);
    h.clock.advance(1000);
    await retry.pass();
    // The third run was never tried, so it goes first; then the oldest of the two tried ones.
    expect(archived().slice(2)).toEqual([threadOf(ids[2]!), threadOf(ids[0]!)]);
  });
});
