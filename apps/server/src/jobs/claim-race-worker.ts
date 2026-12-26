// A worker thread for queue.race.test.ts: opens its own connection to the shared database, waits at a barrier
// so every worker starts claiming at the same moment, then claims until the queue is empty. Runs as plain Node
// (type stripping), not under Vitest, so it imports with .ts extensions like the server does.
import { parentPort, workerData } from 'node:worker_threads';
import { openDatabase } from '../db/database.ts';
import { createJobQueue } from './queue.ts';

const { dataDir, workerId, barrier, workers } = workerData as {
  dataDir: string;
  workerId: string;
  barrier: SharedArrayBuffer;
  workers: number;
};

const db = openDatabase(dataDir);
const queue = createJobQueue({ db });
const counter = new Int32Array(barrier);
const claimed: string[] = [];
const errors: string[] = [];

// Everyone arrives, the last one wakes the rest.
if (Atomics.add(counter, 0, 1) + 1 === workers) Atomics.notify(counter, 0);
else
  while (Atomics.load(counter, 0) < workers) Atomics.wait(counter, 0, Atomics.load(counter, 0), 50);

for (;;) {
  try {
    const job = queue.claimRun(workerId, 'notebook');
    if (!job) break;
    claimed.push(job.jobId);
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
    if (errors.length > 20) break;
  }
}

db.close();
parentPort!.postMessage({ claimed, errors });
