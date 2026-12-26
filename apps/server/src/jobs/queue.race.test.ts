import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../db/database.ts';
import { createJobQueue } from './queue.ts';
import { migratedTestDb, runPayload } from './test-helpers.ts';

const WORKERS = 4;
const JOBS = 60;

interface WorkerResult {
  claimed: string[];
  errors: string[];
}

function runWorker(dataDir: string, workerId: string, barrier: SharedArrayBuffer) {
  return new Promise<WorkerResult>((resolve, reject) => {
    const worker = new Worker(new URL('./claim-race-worker.ts', import.meta.url), {
      workerData: { dataDir, workerId, barrier, workers: WORKERS },
    });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (code !== 0) reject(new Error(`${workerId} exited with ${code}`));
    });
  });
}

// Separate threads with separate connections, released at one barrier, so claims really overlap. The
// same-process test in queue.test.ts only shows that a second connection sees the first claim.
describe('job queue claim race', () => {
  let db: Db;
  let dataDir: string;
  let cleanup: () => void;

  // The worker threads open their own connections from DATA_DIR, so this one needs a database file. A file
  // database syncs to disk on the switch to WAL, the first write and close, and on a busy disk that took up to 12 s
  // on a busy disk: the hooks get 30 s like the test.
  beforeEach(() => {
    ({ db, dataDir, cleanup } = migratedTestDb('artscii-race-', { file: true }));
  }, 30_000);
  afterEach(() => cleanup(), 30_000);

  it('gives every job to exactly one of several racing runners', async () => {
    const queue = createJobQueue({ db });
    const ids = new Set<string>();
    for (let i = 0; i < JOBS; i++) ids.add(queue.enqueueRun(runPayload({ runId: `run-${i}` })));

    const barrier = new SharedArrayBuffer(4);
    const results = await Promise.all(
      Array.from({ length: WORKERS }, (_, i) => runWorker(dataDir, `runner-${i}`, barrier)),
    );

    expect(results.flatMap((r) => r.errors)).toEqual([]);
    const claimed = results.flatMap((r) => r.claimed);
    expect(claimed).toHaveLength(JOBS);
    expect(new Set(claimed)).toEqual(ids);
    for (const id of ids) {
      expect(queue.get(id)).toMatchObject({ status: 'claimed', attempts: 1 });
    }
  }, 30_000);
});
