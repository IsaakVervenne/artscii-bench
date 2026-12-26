import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  JOB_LEASE_MS,
  type CollectedOutput,
  type RunHandle,
  type RunJob,
} from '@artscii/shared/launcher';
import type { Db } from '../db/database.ts';
import { createFakeClock, type FakeClock } from '../jobs/fake-clock.ts';
import { createJobQueue, type JobQueue } from '../jobs/queue.ts';
import { migratedTestDb, runPayload } from '../jobs/test-helpers.ts';
import { T3CliError } from '@artscii/runner/t3cli/errors';
import { createFakeAdapter, type FakeAdapter } from './fake-adapter.ts';
import { processRunJob, resolveRunHandle, type RunJobDeps } from './run-job.ts';

describe('run job driver', () => {
  let db: Db;
  let cleanup: () => void;
  let clock: FakeClock;
  let queue: JobQueue;
  let fake: FakeAdapter;
  let delivered: Array<{ job: RunJob; handle: RunHandle; collected: CollectedOutput }>;

  const deps = (workerId: string, launcher = fake): RunJobDeps => ({
    queue,
    launcher,
    workerId,
    now: clock.now,
    sleep: clock.sleep,
  });
  const deliver = (job: RunJob, handle: RunHandle, collected: CollectedOutput) => {
    delivered.push({ job, handle, collected });
  };
  const starts = () => fake.calls.filter((c) => c.method === 'start');

  beforeEach(() => {
    ({ db, cleanup } = migratedTestDb('artscii-launcher-'));
    clock = createFakeClock();
    queue = createJobQueue({ db, now: clock.now });
    fake = createFakeAdapter({ delayMs: 60_000, now: clock.now });
    delivered = [];
  });
  afterEach(() => cleanup());

  it('finds, starts, reports the thread, polls until done, delivers and completes', async () => {
    const id = queue.enqueueRun(runPayload());
    const job = queue.claimRun('runner-1', 'notebook')!;

    const outcome = await processRunJob(deps('runner-1'), job, deliver);

    expect(outcome.kind).toBe('completed');
    expect(fake.calls.map((c) => c.method).slice(0, 2)).toEqual(['find', 'start']);
    expect(starts()).toHaveLength(1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.collected).toMatchObject({ ok: true, extraction: 'file' });
    expect(queue.get(id)).toMatchObject({ status: 'done', attempts: 1 });
  });

  it('a re-claimed job with a reported thread id resumes that thread and never starts another', async () => {
    const id = queue.enqueueRun(runPayload());
    const first = queue.claimRun('runner-1', 'notebook')!;
    // Runner 1 starts the thread and reports it, then dies: no more heartbeats.
    const resolved = await resolveRunHandle(deps('runner-1'), first);
    expect(resolved).toMatchObject({ ok: true, how: 'started' });
    const threadId = [...fake.threads.keys()][0]!;

    clock.advance(JOB_LEASE_MS);
    const second = queue.claimRun('runner-2', 'notebook')!;
    expect(second.jobId).toBe(id);
    expect(second.threadId).toBe(threadId);

    const outcome = await processRunJob(deps('runner-2'), second, deliver);

    expect(outcome.kind).toBe('completed');
    expect(starts()).toHaveLength(1);
    const findAfterReclaim = fake.calls.filter((c) => c.method === 'find').at(-1);
    expect(findAfterReclaim).toEqual({ method: 'find', threadId });
    expect(delivered[0]!.handle.threadId).toBe(threadId);
    expect(queue.get(id)).toMatchObject({ status: 'done', attempts: 2 });
  });

  it('finds the thread by title when the runner died after starting it but before reporting it', async () => {
    const id = queue.enqueueRun(runPayload());
    const first = queue.claimRun('runner-1', 'notebook')!;
    await fake.start(first); // the crash window: started, never reported
    clock.advance(JOB_LEASE_MS);

    const second = queue.claimRun('runner-2', 'notebook')!;
    expect(second.threadId).toBeNull();
    const resolved = await resolveRunHandle(deps('runner-2'), second);

    expect(resolved).toMatchObject({ ok: true, how: 'found-by-title' });
    expect(starts()).toHaveLength(1);
    // The found thread is reported, so a third claim would resume it by id.
    const threadId = [...fake.threads.keys()][0]!;
    clock.advance(JOB_LEASE_MS);
    expect(queue.claimRun('runner-3', 'notebook')?.threadId).toBe(threadId);
    expect(queue.get(id)!.attempts).toBe(3);
  });

  it('fails instead of starting a second thread when the reported thread is gone', async () => {
    const id = queue.enqueueRun(runPayload({ threadId: 'fake:vanished', threadLink: null }));
    const job = queue.claimRun('runner-1', 'notebook')!;

    const outcome = await processRunJob(deps('runner-1'), job, deliver);

    expect(outcome).toMatchObject({
      kind: 'failed',
      error: expect.stringMatching(/is gone from T3/),
    });
    expect(starts()).toHaveLength(0);
    expect(delivered).toHaveLength(0);
    expect(queue.get(id)!.status).toBe('failed');
  });

  it('reports lost-lease, not failed, when the thread is gone but the lease already ran out', async () => {
    const id = queue.enqueueRun(runPayload({ threadId: 'fake:vanished', threadLink: null }));
    const job = queue.claimRun('runner-1', 'notebook')!;
    clock.advance(JOB_LEASE_MS);
    queue.claimRun('runner-2', 'notebook');

    const outcome = await processRunJob(deps('runner-1'), job, deliver);

    expect(outcome).toMatchObject({
      kind: 'lost-lease',
      reason: expect.stringMatching(/runner-2/),
    });
    expect(starts()).toHaveLength(0);
    expect(queue.get(id)).toMatchObject({ status: 'claimed', claimedBy: 'runner-2' });
  });

  it('keeps the lease through a turn longer than the lease by renewing it', async () => {
    fake = createFakeAdapter({ delayMs: 5 * JOB_LEASE_MS, now: clock.now });
    const id = queue.enqueueRun(runPayload());
    const job = queue.claimRun('runner-1', 'notebook')!;

    const outcome = await processRunJob(deps('runner-1'), job, deliver);

    expect(outcome.kind).toBe('completed');
    expect(queue.get(id)).toMatchObject({ status: 'done', attempts: 1 });
  });

  it('stops with lost-lease when another runner took the job meanwhile', async () => {
    const id = queue.enqueueRun(runPayload());
    const job = queue.claimRun('runner-1', 'notebook')!;
    // A runner that sleeps far past its lease, as a suspended laptop would.
    const stalled: RunJobDeps = {
      ...deps('runner-1'),
      sleep: async (ms) => {
        clock.advance(ms + JOB_LEASE_MS);
        queue.claimRun('runner-2', 'notebook');
      },
    };

    const outcome = await processRunJob(stalled, job, deliver);

    expect(outcome).toMatchObject({
      kind: 'lost-lease',
      reason: expect.stringMatching(/runner-2/),
    });
    expect(delivered).toHaveLength(0);
    expect(queue.get(id)!.claimedBy).toBe('runner-2');
  });

  it('fails the job when the turn ends as needs-approval', async () => {
    fake = createFakeAdapter({ delayMs: 0, outcome: 'needs-approval', now: clock.now });
    const id = queue.enqueueRun(runPayload());
    const job = queue.claimRun('runner-1', 'notebook')!;

    const outcome = await processRunJob(deps('runner-1'), job, deliver);

    expect(outcome).toMatchObject({
      kind: 'failed',
      error: expect.stringMatching(/needs-approval/),
    });
    expect(queue.get(id)!.status).toBe('failed');
  });

  it('gives the job back when the adapter throws, keeping the reported thread', async () => {
    const id = queue.enqueueRun(runPayload());
    const job = queue.claimRun('runner-1', 'notebook')!;
    const flaky: FakeAdapter = {
      ...fake,
      status: async () => {
        throw new Error('T3 did not answer within 10 s');
      },
    };

    const outcome = await processRunJob(deps('runner-1', flaky), job, deliver);

    expect(outcome).toEqual({ kind: 'released', reason: 'T3 did not answer within 10 s' });
    const info = queue.get(id)!;
    expect(info.status).toBe('queued');
    expect(info.error).toContain('T3 did not answer');
    expect(queue.claimRun('runner-2', 'notebook')?.threadId).toMatch(/^fake:/);
  });

  it('fails the job on its first claim when the CLI refuses the command', async () => {
    const id = queue.enqueueRun(runPayload());
    const job = queue.claimRun('runner-1', 'notebook')!;
    const refusing: FakeAdapter = {
      ...fake,
      status: async () => {
        throw new T3CliError('`t3 thread show` failed (exit 1): Unrecognized flag --jsn', 1, '');
      },
    };

    const outcome = await processRunJob(deps('runner-1', refusing), job, deliver);

    expect(outcome).toMatchObject({
      kind: 'failed',
      error: expect.stringContaining('`t3 thread show` failed (exit 1): Unrecognized flag --jsn'),
    });
    const info = queue.get(id)!;
    expect(info).toMatchObject({ status: 'failed', attempts: 1 });
    expect(info.error).toContain('Unrecognized flag --jsn');
    expect(info.error).not.toContain('Gave up');
    expect(queue.claimRun('runner-2', 'notebook')).toBeNull();
  });
});
