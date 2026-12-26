import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  JOB_HEARTBEAT_MS,
  JOB_LEASE_MS,
  JOB_MAX_ATTEMPTS,
  type RunJobPayload,
} from '@artscii/shared/launcher';
import { openDatabase, type Db } from '../db/database.ts';
import { createFakeClock, type FakeClock } from './fake-clock.ts';
import { createJobQueue, type JobQueue } from './queue.ts';
import { migratedTestDb, runPayload } from './test-helpers.ts';

describe('job queue', () => {
  let db: Db;
  let cleanup: () => void;
  let clock: FakeClock;
  let queue: JobQueue;

  beforeEach(() => {
    ({ db, cleanup } = migratedTestDb());
    clock = createFakeClock();
    queue = createJobQueue({ db, now: clock.now });
  });
  afterEach(() => cleanup());

  it('claims the oldest queued job under a 2-minute lease and counts the claim', () => {
    const first = queue.enqueueRun(runPayload({ runId: 'run-a' }));
    clock.advance(1);
    queue.enqueueRun(runPayload({ runId: 'run-b' }));

    const job = queue.claimRun('runner-1', 'notebook');
    expect(job?.jobId).toBe(first);
    expect(job?.runId).toBe('run-a');
    const info = queue.get(first)!;
    expect(info.status).toBe('claimed');
    expect(info.claimedBy).toBe('runner-1');
    expect(info.attempts).toBe(1);
    expect(Date.parse(info.leaseExpiresAt!) - clock.now().getTime()).toBe(JOB_LEASE_MS);
  });

  // Two connections need a database file, unlike the other tests here. A file database syncs to disk on the
  // switch to WAL, the first write and close, and on a busy disk that took up to 12 s in #114; so 30 s, and the
  // setup and both closes run inside the test, not in the hooks with their 10 s.
  it('gives a job to one claimer only, also across two connections', { timeout: 30_000 }, () => {
    const file = migratedTestDb('artscii-jobs-', { file: true });
    const other = openDatabase(file.dataDir);
    try {
      const fileQueue = createJobQueue({ db: file.db, now: clock.now });
      const otherQueue = createJobQueue({ db: other, now: clock.now });
      fileQueue.enqueueRun(runPayload());
      expect(fileQueue.claimRun('runner-1', 'notebook')).not.toBeNull();
      expect(otherQueue.claimRun('runner-2', 'notebook')).toBeNull();
      expect(fileQueue.claim('runner-3')).toBeNull();
    } finally {
      other.close();
      file.cleanup();
    }
  });

  it('claims only jobs of the runner host and the asked kinds', () => {
    queue.enqueueRun(runPayload({ hostId: 'studio' }));
    queue.enqueue('capture', { outputId: 'x' });
    expect(queue.claimRun('runner-1', 'notebook')).toBeNull();
    expect(queue.claim('runner-1', { kinds: ['run'], hostId: 'studio' })?.kind).toBe('run');
    expect(queue.claim('runner-1', { kinds: ['capture'] })?.kind).toBe('capture');
  });

  it('refuses a second open job for the same run', () => {
    queue.enqueueRun(runPayload());
    expect(() => queue.enqueueRun(runPayload())).toThrow(/already has a queued or claimed job/);
  });

  it('refuses a payload that does not match the schema', () => {
    expect(() => queue.enqueueRun({ ...runPayload(), extra: 1 } as RunJobPayload)).toThrow();
  });

  it('renews the lease on heartbeat, so a long turn keeps its job', () => {
    const id = queue.enqueueRun(runPayload());
    queue.claimRun('runner-1', 'notebook');
    // Ten minutes of heartbeats every 30 s: far past one lease, still the same claim.
    for (let i = 0; i < 20; i++) {
      clock.advance(JOB_HEARTBEAT_MS);
      const beat = queue.heartbeat(id, 'runner-1');
      expect(beat.ok).toBe(true);
      expect(queue.claimRun('runner-2', 'notebook')).toBeNull();
    }
    const info = queue.get(id)!;
    expect(info.attempts).toBe(1);
    expect(Date.parse(info.leaseExpiresAt!) - clock.now().getTime()).toBe(JOB_LEASE_MS);
  });

  it('puts a job back in the queue once its lease runs out, and the next claim counts again', () => {
    const id = queue.enqueueRun(runPayload());
    queue.claimRun('runner-1', 'notebook');

    clock.advance(JOB_LEASE_MS - 1);
    expect(queue.requeueExpired()).toEqual({ requeued: [], failed: [] });
    expect(queue.claimRun('runner-2', 'notebook')).toBeNull();

    clock.advance(1);
    expect(queue.requeueExpired()).toEqual({ requeued: [id], failed: [] });
    const queued = queue.get(id)!;
    expect(queued.status).toBe('queued');
    expect(queued.claimedBy).toBeNull();
    expect(queued.error).toMatch(/claim 1 of 3 ended because the lease of runner-1 ran out/);

    const again = queue.claimRun('runner-2', 'notebook');
    expect(again?.jobId).toBe(id);
    expect(queue.get(id)!.attempts).toBe(2);
  });

  it('lets a claim take a job whose lease ran out without a separate sweep', () => {
    const id = queue.enqueueRun(runPayload());
    queue.claimRun('runner-1', 'notebook');
    clock.advance(JOB_LEASE_MS);
    expect(queue.claimRun('runner-2', 'notebook')?.jobId).toBe(id);
  });

  it('refuses heartbeat, report and finish from a runner whose lease ran out', () => {
    const id = queue.enqueueRun(runPayload());
    queue.claimRun('runner-1', 'notebook');
    clock.advance(JOB_LEASE_MS);

    // Expired but not yet swept: the lease is lost all the same, so the outcome does not depend on a sweep.
    const late = queue.heartbeat(id, 'runner-1');
    expect(late).toEqual({ ok: false, reason: expect.stringMatching(/lease on job .* ran out/) });

    queue.claimRun('runner-2', 'notebook');
    expect(queue.heartbeat(id, 'runner-1')).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/held by runner-2/),
    });
    expect(queue.complete(id, 'runner-1').ok).toBe(false);
    expect(queue.fail(id, 'runner-1', 'x').ok).toBe(false);
    expect(queue.reportThread(id, 'runner-1', { threadId: 't', threadLink: null }).ok).toBe(false);
    expect(queue.get(id)!.claimedBy).toBe('runner-2');
  });

  it(`fails a job after ${JOB_MAX_ATTEMPTS} claims whose leases ran out, saying what to check`, () => {
    const id = queue.enqueueRun(runPayload({ hostId: 'studio' }));
    for (let attempt = 1; attempt <= JOB_MAX_ATTEMPTS; attempt++) {
      expect(queue.claimRun(`runner-${attempt}`, 'studio')?.jobId).toBe(id);
      clock.advance(JOB_LEASE_MS);
    }
    expect(queue.requeueExpired()).toEqual({ requeued: [], failed: [id] });
    const failed = queue.get(id)!;
    expect(failed.status).toBe('failed');
    expect(failed.attempts).toBe(JOB_MAX_ATTEMPTS);
    expect(failed.error).toContain(`Gave up after ${JOB_MAX_ATTEMPTS} claims`);
    expect(failed.error).toContain('the lease of runner-3 ran out');
    expect(failed.error).toContain(
      'the runner on host studio is running and that T3 answers there',
    );
    expect(queue.claimRun('runner-4', 'studio')).toBeNull();
    // A failed job no longer blocks a new job for the same run.
    expect(() => queue.enqueueRun(runPayload({ hostId: 'studio' }))).not.toThrow();
  });

  it('counts a release as an attempt and fails past the maximum with the runner reason', () => {
    const id = queue.enqueueRun(runPayload());
    for (let attempt = 1; attempt < JOB_MAX_ATTEMPTS; attempt++) {
      queue.claimRun('runner-1', 'notebook');
      expect(queue.release(id, 'runner-1', 'T3 did not answer')).toEqual({ ok: true });
      expect(queue.get(id)!.status).toBe('queued');
    }
    queue.claimRun('runner-1', 'notebook');
    queue.release(id, 'runner-1', 'T3 did not answer');
    const failed = queue.get(id)!;
    expect(failed.status).toBe('failed');
    expect(failed.error).toContain('runner-1 gave it back: T3 did not answer');
  });

  it('completes and fails only for the holder, and clears the lease', () => {
    const a = queue.enqueueRun(runPayload({ runId: 'run-a' }));
    const b = queue.enqueueRun(runPayload({ runId: 'run-b' }));
    queue.claimRun('runner-1', 'notebook');
    queue.claimRun('runner-1', 'notebook');
    expect(queue.complete(a, 'runner-2').ok).toBe(false);
    expect(queue.complete(a, 'runner-1')).toEqual({ ok: true });
    expect(queue.fail(b, 'runner-1', 'needs approval')).toEqual({ ok: true });
    expect(queue.get(a)).toMatchObject({ status: 'done', claimedBy: null, leaseExpiresAt: null });
    expect(queue.get(b)).toMatchObject({ status: 'failed', error: 'needs approval' });
    // Done and failed are final: no sweep or claim brings them back.
    clock.advance(JOB_LEASE_MS * 10);
    expect(queue.requeueExpired()).toEqual({ requeued: [], failed: [] });
    expect(queue.claimRun('runner-1', 'notebook')).toBeNull();
  });

  it('keeps a reported thread id through a re-claim', () => {
    const id = queue.enqueueRun(runPayload());
    queue.claimRun('runner-1', 'notebook');
    expect(
      queue.reportThread(id, 'runner-1', { threadId: 'mcp:abc', threadLink: 't3://thread/abc' }).ok,
    ).toBe(true);
    clock.advance(JOB_LEASE_MS);
    const again = queue.claimRun('runner-2', 'notebook')!;
    expect(again.threadId).toBe('mcp:abc');
    expect(again.threadLink).toBe('t3://thread/abc');
  });

  it('fails a claimed job whose payload no longer parses and moves on to the next', () => {
    const broken = queue.enqueue('run', { runId: 'old', hostId: 'notebook' });
    clock.advance(1);
    const good = queue.enqueueRun(runPayload({ runId: 'run-good' }));
    expect(queue.claimRun('runner-1', 'notebook')?.jobId).toBe(good);
    expect(queue.get(broken)).toMatchObject({
      status: 'failed',
      error: expect.stringMatching(/does not match this version of ArtSCII/),
    });
  });
});
