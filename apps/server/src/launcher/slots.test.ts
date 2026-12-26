// The runner's claim slots, in the server process against the fake `t3` CLI: several turns at once, each
// account still capped by its max_parallel in the gate, the host's chores once per host, one worker id per slot, and
// no overlap between a run's archive and its next follow-up. Nothing here talks to a real T3.
import { ulid } from 'ulid';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  AccountLimit,
  RunHandle,
  RunJob,
  TargetCapability,
  TurnStatus,
} from '@artscii/shared/launcher';
import type { T3CliAdapter } from '@artscii/runner/t3cli/adapter';
import { harness, type Harness } from '../../../../runner/test/harness.ts';
import type { Db } from '../db/database.ts';
import { createFollowUpStore } from '../followups/store.ts';
import { createJobQueue, type JobQueue } from '../jobs/queue.ts';
import { migratedTestDb } from '../jobs/test-helpers.ts';
import { createLimitGate } from '../limits/gate.ts';
import { importPrompts } from '../prompts/import.ts';
import { collectManualAnswer } from '../runs/collect.ts';
import { findPromptVersion } from '../runs/prompt-version.ts';
import { createT3Runner, recordHostHealth, seedTargets } from './t3cli.ts';

const DOC = '<!DOCTYPE html>\n<html><body>tulip</body></html>\n';
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const KEY_WORK = 'a'.repeat(64);
const KEY_GEMINI = 'b'.repeat(64);

const CAP_WORK: TargetCapability = {
  hostId: 'notebook',
  providerInstanceId: 'claudeAgent_claude_3',
  harness: 'claudeAgent',
  authKind: 'subscription',
  accountKey: KEY_WORK,
  label: 'Claude-3',
  models: [{ slug: 'claude-haiku-5-5', family: 'claude', isDefault: true }],
  refusedModels: [],
  options: [],
};
const CAP_GEMINI: TargetCapability = {
  hostId: 'notebook',
  providerInstanceId: 'antigravity',
  harness: 'antigravity',
  authKind: 'subscription',
  accountKey: KEY_GEMINI,
  label: 'Antigravity',
  models: [{ slug: 'gemini-4-neon', family: 'gemini', isDefault: true }],
  refusedModels: [],
  options: [],
};
const MODEL_OF: Record<string, string> = {
  claudeAgent_claude_3: 'claude-haiku-5-5',
  antigravity: 'gemini-4-neon',
};

/** Real time: the slots and the host loop wait on real timers, while the fake clock only moves when polled. */
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(what: string, ok: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}.`);
    await pause(25);
  }
}

// Every test spawns the fake `t3` CLI as real Node processes, several at once here.
describe('runner claim slots', { timeout: 60_000 }, () => {
  let db: Db;
  let dataDir: string;
  let cleanup: () => void;
  let h: Harness;
  let queue: JobQueue;
  let stops: (() => void)[];

  beforeEach(() => {
    ({ db, dataDir, cleanup } = migratedTestDb('artscii-slots-'));
    importPrompts(db);
    h = harness();
    queue = createJobQueue({
      db,
      now: h.clock.now,
      admission: createLimitGate({ db, now: h.clock.now }),
    });
    stops = [];
    recordHostHealth(db, {
      hostId: 'notebook',
      ok: true,
      t3Version: 'v',
      checkedAt: h.clock.now().toISOString(),
      problem: null,
    });
    seedTargets(db, 'notebook', [CAP_WORK, CAP_GEMINI], h.clock.now);
  });
  afterEach(async () => {
    for (const stop of stops) stop();
    // Turns in flight at stop() run on; give their fake CLI calls a moment before the folder goes.
    await pause(100);
    cleanup();
    h.cleanup();
  });

  const maxParallel = (key: string, n: number) =>
    db.prepare('UPDATE account SET max_parallel = ? WHERE key_hash = ?').run(n, key);

  /** Fresh OK readings for both accounts, so the gate decides on max_parallel alone. */
  const readings = (): AccountLimit[] =>
    [
      [KEY_WORK, 'claudeAgent_claude_3'],
      [KEY_GEMINI, 'antigravity'],
    ].map(([accountKey, instance]) => ({
      hostId: 'notebook',
      accountKey: accountKey!,
      providerInstanceIds: [instance!],
      checkedAt: h.clock.now().toISOString(),
      fiveHour: { usedPercent: 10, resetsAt: '2026-11-27T15:00:00.000Z' },
      week: { usedPercent: 10, resetsAt: '2026-12-01T08:00:00.000Z' },
      unavailable: null,
    }));

  /** A queued T3 run of tulip-bloom@v1 on the seeded target of `instance`. */
  function queuedRun(instance: string): { runId: string; jobId: string } {
    const target = db
      .prepare<[string], { id: string }>('SELECT id FROM target WHERE provider_instance_id = ?')
      .get(instance)!;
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
      hostId: 'notebook',
      prompt: { slug: 'tulip-bloom', version: 1 },
      mode: 'agentic',
      message: 'Make a tulip.',
      target: { providerInstanceId: instance, model: MODEL_OF[instance]!, options: {} },
      threadId: null,
      threadLink: null,
    });
    // A millisecond apart, so the claim order (created_at, id) is the order of the calls.
    h.clock.advance(1);
    return { runId, jobId };
  }

  /** The harness adapter with both accounts' caches, and `extra` over it. */
  function adapter(extra: Partial<T3CliAdapter> = {}): T3CliAdapter {
    const base = h.adapter({ fenced: collectManualAnswer });
    return {
      ...base,
      limits: async () => readings(),
      capabilities: async () => [CAP_WORK, CAP_GEMINI],
      ...extra,
    };
  }

  function startRunner(a: T3CliAdapter, slots: number, idleMs: number, q: JobQueue = queue) {
    const loop = createT3Runner({
      db,
      dataDir,
      maxOutputBytes: 1 << 20,
      queue: q,
      adapter: a,
      log: silent,
      now: h.clock.now,
      sleep: h.clock.sleep,
      // Short fake polls, so the shared fake clock never outruns a lease while several slots poll it.
      pollMs: 1000,
      slots,
      idleMs,
    });
    stops.push(() => loop.stop());
    return loop;
  }

  const jobStatus = (jobId: string) => queue.get(jobId)?.status;
  const runRow = (runId: string) =>
    db
      .prepare<
        [string],
        { status: string; t3_archive: string | null; t3_thread_id: string | null }
      >('SELECT status, t3_archive, t3_thread_id FROM run WHERE id = ?')
      .get(runId)!;

  it('drives turns of two accounts at once, never more per account than its max_parallel', async () => {
    maxParallel(KEY_WORK, 1);
    maxParallel(KEY_GEMINI, 3);
    h.state(
      (s) => (s.nextScript = { runningPolls: 2, files: { 'index.html': DOC }, reply: 'done' }),
    );
    const jobs = [
      queuedRun('claudeAgent_claude_3'),
      queuedRun('claudeAgent_claude_3'),
      queuedRun('antigravity'),
      queuedRun('antigravity'),
      queuedRun('antigravity'),
      queuedRun('antigravity'),
    ];

    // A turn counts from the moment the slot asks T3 to start it until a poll sees it end.
    const inFlight = new Map<string, string>();
    const peak = new Map<string, number>();
    let peakTotal = 0;
    let holders: string[] = [];
    const base = adapter();
    const wrapped = adapter({
      async start(job: RunJob): Promise<RunHandle> {
        inFlight.set(job.runId, job.target.providerInstanceId);
        const instance = job.target.providerInstanceId;
        const n = [...inFlight.values()].filter((i) => i === instance).length;
        peak.set(instance, Math.max(peak.get(instance) ?? 0, n));
        peakTotal = Math.max(peakTotal, inFlight.size);
        if (inFlight.size === 4) {
          holders = db
            .prepare<[], { claimed_by: string }>(
              `SELECT claimed_by FROM job WHERE status = 'claimed' ORDER BY claimed_by`,
            )
            .all()
            .map((r) => r.claimed_by);
        }
        return base.start(job);
      },
      async status(handle: RunHandle): Promise<TurnStatus> {
        const status = await base.status(handle);
        if (status.state !== 'running') {
          inFlight.delete(handle.runId);
          return status;
        }
        // Hold every running turn until the four the gate admits run at once (or 10 s pass), so the test sees
        // the slots overlap instead of depending on how fast each fake CLI call happens to be.
        const end = Date.now() + 10_000;
        while (peakTotal < 4 && Date.now() < end) await pause(20);
        return status;
      },
    });

    const loop = startRunner(wrapped, 5, 200);
    await loop.limits.reportNow();
    loop.start();
    await until('every run to finish', () => jobs.every((j) => jobStatus(j.jobId) === 'done'));
    loop.stop();

    // Four turns at once: all three the Gemini account allows and the one the Claude account allows, never more.
    expect(peak.get('claudeAgent_claude_3')).toBe(1);
    expect(peak.get('antigravity')).toBe(3);
    expect(peakTotal).toBe(4);
    // Each held by its own slot, as the run board's "Claimed by" shows it.
    expect(holders).toHaveLength(4);
    expect(new Set(holders).size).toBe(4);
    for (const holder of holders) expect(holder).toMatch(/^in-process:notebook:slot[1-5]$/);
    for (const { runId } of jobs) {
      expect(runRow(runId)).toMatchObject({ status: 'done', t3_archive: 'archived' });
    }
    // One thread per run: no job was driven twice.
    expect(h.state().calls.filter((c) => c.args[1] === 'start')).toHaveLength(6);
  });

  it("checks the host once per round, not once per slot, and stop() ends every slot's claiming", async () => {
    const counts = { health: 0, capabilities: 0 };
    const base = adapter();
    const wrapped = adapter({
      async health(hostId) {
        counts.health++;
        return base.health(hostId);
      },
      async capabilities(hostId) {
        counts.capabilities++;
        return base.capabilities(hostId);
      },
    });
    const claimers: string[] = [];
    const watched: JobQueue = {
      ...queue,
      claimRun(workerId, hostId) {
        claimers.push(workerId);
        return queue.claimRun(workerId, hostId);
      },
    };

    // Idle slots and the host loop look again only after a minute, so one round is all this test sees.
    const loop = startRunner(wrapped, 4, 60_000, watched);
    loop.start();
    await until('every slot to claim once', () => new Set(claimers).size === 4);
    await pause(200);

    expect(counts).toEqual({ health: 1, capabilities: 1 });
    expect([...new Set(claimers)].sort()).toEqual(loop.workerIds());
    expect(loop.workerIds()).toEqual([
      'in-process:notebook:slot1',
      'in-process:notebook:slot2',
      'in-process:notebook:slot3',
      'in-process:notebook:slot4',
    ]);

    // stop() wakes the waiting slots and the host loop, and none of them claims or checks again.
    loop.stop();
    const after = claimers.length;
    queuedRun('antigravity');
    await pause(300);
    expect(claimers).toHaveLength(after);
    expect(counts.health).toBe(1);
  });

  it("keeps the other slots driving when one slot's job fails", async () => {
    h.state(
      (s) => (s.nextScript = { runningPolls: 1, files: { 'index.html': DOC }, reply: 'done' }),
    );
    const broken = queuedRun('claudeAgent_claude_3');
    const fine = queuedRun('antigravity');
    const base = adapter();
    const wrapped = adapter({
      async start(job: RunJob) {
        if (job.runId === broken.runId) {
          throw Object.assign(new Error('T3 refused the model'), { permanent: true });
        }
        return base.start(job);
      },
    });

    const loop = startRunner(wrapped, 2, 200);
    await loop.limits.reportNow();
    loop.start();
    await until(
      'both jobs to end',
      () => jobStatus(broken.jobId) === 'failed' && jobStatus(fine.jobId) === 'done',
    );
    loop.stop();
    expect(runRow(fine.runId)).toMatchObject({ status: 'done', t3_archive: 'archived' });
    expect(runRow(broken.runId).status).toBe('failed');
  });

  it('lets a follow-up claimed while its run is still being archived wait for the archive', async () => {
    h.state(
      (s) => (s.nextScript = { runningPolls: 0, files: { 'index.html': DOC }, reply: 'done' }),
    );
    const { runId, jobId } = queuedRun('antigravity');
    const events: string[] = [];
    let releaseArchive!: () => void;
    const archiveHeld = new Promise<void>((r) => (releaseArchive = r));
    const base = adapter();
    const wrapped = adapter({
      async archive(handle: RunHandle) {
        events.push(`archive ${handle.turn.ordinal} begins`);
        // Only the first turn's archive hangs: the moment a follow-up can be queued and claimed meanwhile.
        if (handle.turn.ordinal === 0) await archiveHeld;
        const result = await base.archive(handle);
        events.push(`archive ${handle.turn.ordinal} ends`);
        return result;
      },
      async followUp(handle, message, ordinal) {
        events.push(`follow-up ${ordinal ?? '?'} sent`);
        return base.followUp(handle, message, ordinal);
      },
    });

    const loop = startRunner(wrapped, 2, 100);
    await loop.limits.reportNow();
    loop.start();
    // The first turn is stored and its job done; its slot now hangs in the archive call.
    await until('the first turn to complete', () => jobStatus(jobId) === 'done');
    await until('the archive to begin', () => events.includes('archive 0 begins'));
    const outputId = db
      .prepare<[string], { id: string }>('SELECT id FROM output WHERE run_id = ?')
      .get(runId)!.id;
    const followUp = createFollowUpStore({ db, dataDir, now: h.clock.now }).queue(
      queue,
      outputId,
      'Make it pink.',
    );
    await until(
      'the other slot to claim the follow-up',
      () => jobStatus(followUp.jobId) === 'claimed',
    );
    await pause(300);
    expect(events).toEqual(['archive 0 begins']);

    releaseArchive();
    await until('the follow-up to finish', () => jobStatus(followUp.jobId) === 'done');
    await until('its archive', () => events.includes('archive 1 ends'));
    loop.stop();
    expect(events).toEqual([
      'archive 0 begins',
      'archive 0 ends',
      'follow-up 1 sent',
      'archive 1 begins',
      'archive 1 ends',
    ]);
    expect(runRow(runId)).toMatchObject({ t3_archive: 'archived' });
  });

  it('sends a follow-up only under a live lease, even when its lease ran out while it waited', async () => {
    h.state(
      (s) => (s.nextScript = { runningPolls: 0, files: { 'index.html': DOC }, reply: 'done' }),
    );
    const { runId, jobId } = queuedRun('antigravity');
    let followUpJobId: string | null = null;
    const sends: { live: boolean; holder: string | null }[] = [];
    let releaseArchive!: () => void;
    const archiveHeld = new Promise<void>((r) => (releaseArchive = r));
    let archive0 = 'not begun';
    const base = adapter();
    const wrapped = adapter({
      async archive(handle: RunHandle) {
        if (handle.turn.ordinal !== 0) return base.archive(handle);
        archive0 = 'begun';
        await archiveHeld;
        const result = await base.archive(handle);
        archive0 = 'ended';
        return result;
      },
      async followUp(handle, message, ordinal) {
        const job = queue.get(followUpJobId!)!;
        sends.push({
          live:
            job.status === 'claimed' &&
            job.leaseExpiresAt !== null &&
            job.leaseExpiresAt > h.clock.now().toISOString(),
          holder: job.claimedBy,
        });
        return base.followUp(handle, message, ordinal);
      },
    });
    // While closed, no slot can claim a follow-up again, so the job whose lease ran out stays with its stale holder.
    let claimsClosed = false;
    const gated: JobQueue = {
      ...queue,
      claim: (workerId, filter) => (claimsClosed ? null : queue.claim(workerId, filter)),
    };

    const loop = startRunner(wrapped, 2, 100, gated);
    await loop.limits.reportNow();
    loop.start();
    await until('the first turn to complete', () => jobStatus(jobId) === 'done');
    await until('the archive to begin', () => archive0 === 'begun');
    const outputId = db
      .prepare<[string], { id: string }>('SELECT id FROM output WHERE run_id = ?')
      .get(runId)!.id;
    followUpJobId = createFollowUpStore({ db, dataDir, now: h.clock.now }).queue(
      queue,
      outputId,
      'Make it pink.',
    ).jobId;
    await until(
      'the other slot to claim the follow-up',
      () => jobStatus(followUpJobId!) === 'claimed',
    );

    // The archive outlasts the waiting follow-up's lease: that slot must not unarchive or send any more.
    claimsClosed = true;
    h.clock.advance(3 * 60 * 1000);
    await loop.limits.reportNow();
    releaseArchive();
    await until('the archive to end', () => archive0 === 'ended');
    await pause(500);
    // Neither unarchived (the run stays as the first turn's archive left it) nor sent.
    expect(runRow(runId).t3_archive).toBe('archived');
    expect(sends).toEqual([]);

    // Claimed again, it goes out once, under the new holder's lease.
    claimsClosed = false;
    await until('the follow-up to finish', () => jobStatus(followUpJobId!) === 'done');
    loop.stop();
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ live: true, holder: expect.stringMatching(/:slot[12]$/) });
    expect(runRow(runId)).toMatchObject({ t3_archive: 'archived' });
  });
});
