// The server side of captures (ADR 0011): capture jobs in the job queue, the signed render URL a claim
// hands out, and the files and `capture` rows a finished job leaves. The worker only ever sees a render URL and
// a plan; it never names a file and never touches the database.
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ulid } from 'ulid';
import {
  CAPTURE_JOB_KIND,
  CAPTURES_DIR,
  MAX_CAPTURE_FILE_BYTES,
  REALTIME_CAPTURE_PLAN,
  captureFileName,
  captureJobPayloadSchema,
  type CaptureClock,
  type CaptureCompleteRequest,
  type CaptureInfo,
  type CaptureJob,
  type CaptureJobPayload,
  type CaptureKind,
  type CapturePlan,
} from '@artscii/shared/captures';
import { JOB_HEARTBEAT_MS } from '@artscii/shared/launcher';
import type { Db } from '../db/database.ts';
import type { FinishResult, JobQueue, LeaseResult } from '../jobs/queue.ts';
import { resolveOutputPath } from '../outputs/storage.ts';
import type { OutputResolver } from '../render/resolver.ts';
import type { RenderSigner } from '../render/signing.ts';
import { countedRun, fakeRun } from '../runs/counted.ts';
import { pngSize } from './png.ts';

/** Outputs enqueued per sweep, so a first start over a large backlog does not hold the write lock for long. */
const SWEEP_LIMIT = 200;

/** Job ids are ULIDs; the pattern keeps one safe as a folder name. */
const JOB_ID_PATTERN = /^[A-Za-z0-9]{1,64}$/;

export interface CaptureStoreOptions {
  db: Db;
  dataDir: string;
  queue: JobQueue;
  signer: RenderSigner;
  resolver: OutputResolver;
  /** Public base of the render listener, e.g. http://127.0.0.1:8788. */
  renderOrigin: string;
  plan?: CapturePlan;
  now?: () => Date;
}

export type CompleteResult =
  { ok: true; captures: CaptureInfo[] } | { ok: false; status: 400 | 404 | 409; error: string };

export interface CaptureStore {
  /**
   * Queues one capture job for every counted output that has never had one. Runs before each claim, so every
   * output gets captured however it arrived (manual, T3, fake runner, a follow-up), and outputs stored
   * before captures existed are caught up the first time a worker asks.
   */
  enqueueMissing(): string[];
  claim(workerId: string): Promise<CaptureJob | null>;
  complete(jobId: string, request: CaptureCompleteRequest): CompleteResult;
  fail(jobId: string, workerId: string, error: string, retry: boolean): FinishResult;
  heartbeat(jobId: string, workerId: string): LeaseResult;
  list(outputId: string): CaptureInfo[];
}

interface CaptureRow {
  id: string;
  output_id: string;
  job_id: string | null;
  kind: string;
  viewport: string;
  width: number;
  height: number;
  duration_ms: number;
  clock: CaptureClock;
  path: string;
  bytes: number;
  sha256: string;
  created_at: string;
}

function toInfo(row: CaptureRow): CaptureInfo {
  return {
    id: row.id,
    outputId: row.output_id,
    jobId: row.job_id,
    kind: row.kind,
    viewport: row.viewport,
    width: row.width,
    height: row.height,
    durationMs: row.duration_ms,
    clock: row.clock,
    path: row.path,
    bytes: row.bytes,
    sha256: row.sha256,
    createdAt: row.created_at,
  };
}

interface CheckedFile {
  kind: CaptureKind;
  name: string;
  durationMs: number;
  data: Buffer;
  width: number;
  height: number;
}

/** Checks the uploads against the job's plan: one thumb, one still per planned time, one contact sheet. */
function checkFiles(
  plan: CapturePlan,
  files: CaptureCompleteRequest['files'],
): { ok: true; files: CheckedFile[] } | { ok: false; error: string } {
  const checked: CheckedFile[] = [];
  const names = new Set<string>();
  for (const file of files) {
    const data = Buffer.from(file.pngBase64, 'base64');
    if (data.length > MAX_CAPTURE_FILE_BYTES) {
      return {
        ok: false,
        error: `The ${file.kind} is larger than ${MAX_CAPTURE_FILE_BYTES} bytes.`,
      };
    }
    const size = pngSize(data);
    if (!size) return { ok: false, error: `The ${file.kind} is not a PNG.` };
    if (file.kind === 'still' && !plan.stillTimesMs.includes(file.plannedMs)) {
      return { ok: false, error: `No still is planned at ${file.plannedMs} ms.` };
    }
    const name = captureFileName(file.kind, file.plannedMs);
    if (names.has(name)) return { ok: false, error: `${name} was sent twice.` };
    names.add(name);
    if (
      file.kind === 'still' &&
      (size.width !== plan.viewport.width || size.height !== plan.viewport.height)
    ) {
      return {
        ok: false,
        error: `${name} is ${size.width}x${size.height}, not the planned viewport.`,
      };
    }
    if (
      file.kind === 'thumb' &&
      (size.width !== plan.tile.width || size.height !== plan.tile.height)
    ) {
      return {
        ok: false,
        error: `The thumb is ${size.width}x${size.height}, not the planned tile size.`,
      };
    }
    checked.push({ kind: file.kind, name, durationMs: file.atMs, data, ...size });
  }
  const expected = [
    captureFileName('thumb', 0),
    captureFileName('contact-sheet', 0),
    ...plan.stillTimesMs.map((t) => captureFileName('still', t)),
  ];
  const missing = expected.filter((n) => !names.has(n));
  if (missing.length > 0) return { ok: false, error: `Missing ${missing.join(', ')}.` };
  return { ok: true, files: checked };
}

export function createCaptureStore(options: CaptureStoreOptions): CaptureStore {
  const { db, dataDir, queue, signer, resolver, renderOrigin } = options;
  const plan = options.plan ?? REALTIME_CAPTURE_PLAN;
  const now = options.now ?? (() => new Date());

  const outputPath = db.prepare<[string], { path: string }>('SELECT path FROM output WHERE id = ?');
  const insert = db.prepare(
    `INSERT INTO capture (id, output_id, job_id, kind, viewport, width, height, duration_ms, clock, path, bytes,
                          sha256, created_at)
     VALUES (@id, @outputId, @jobId, @kind, @viewport, @width, @height, @durationMs, 'realtime', @path, @bytes,
             @sha256, @createdAt)`,
  );
  const byOutput = db.prepare<[string], CaptureRow>(
    `SELECT * FROM capture WHERE output_id = ? ORDER BY kind, duration_ms, id`,
  );
  const byJob = db.prepare<[string], CaptureRow>(
    `SELECT * FROM capture WHERE job_id = ? ORDER BY kind, duration_ms, id`,
  );
  const jobPayload = db.prepare<[string], { payload_json: string }>(
    `SELECT payload_json FROM job WHERE id = ? AND kind = '${CAPTURE_JOB_KIND}'`,
  );

  const enqueueTx = db.transaction((): string[] => {
    // Flagged runs are left out (countedRun): a run entered by mistake should not cost a capture. A fake run is
    // flagged too, but is captured (fakeRun): trying the capture path without spending limits is what it is for.
    // Prepared here, not once above, so the countedRun guard test sees the query and its .all() together. The `+` on
    // o.id drops its TEXT affinity; without it SQLite scans job_capture_output instead of searching it
    // (checked with EXPLAIN QUERY PLAN). Each sweep still reads every output row once, which is cheap at the
    // few thousand outputs a personal benchmark holds.
    const uncaptured = db
      .prepare<[number], { id: string }>(
        `SELECT o.id FROM output o JOIN run r ON r.id = o.run_id
         WHERE (${countedRun('r')} OR ${fakeRun('r')})
           AND NOT EXISTS (SELECT 1 FROM job j
                           WHERE j.kind = '${CAPTURE_JOB_KIND}'
                             AND json_extract(j.payload_json, '$.outputId') = +o.id)
         ORDER BY o.created_at, o.id
         LIMIT ?`,
      )
      .all(SWEEP_LIMIT);
    const ids: string[] = [];
    for (const { id } of uncaptured) {
      const payload: CaptureJobPayload = { outputId: id, plan };
      ids.push(queue.enqueue(CAPTURE_JOB_KIND, payload));
    }
    return ids;
  });

  function payloadOf(jobId: string): CaptureJobPayload | null {
    const row = jobPayload.get(jobId);
    if (!row) return null;
    const parsed = captureJobPayloadSchema.safeParse(JSON.parse(row.payload_json));
    return parsed.success ? parsed.data : null;
  }

  const enqueueMissing = (): string[] => enqueueTx.immediate();
  const isCaptureJob = (jobId: string): boolean => queue.get(jobId)?.kind === CAPTURE_JOB_KIND;

  return {
    enqueueMissing,

    async claim(workerId) {
      enqueueMissing();
      for (;;) {
        const claimed = queue.claim(workerId, { kinds: [CAPTURE_JOB_KIND] });
        if (!claimed) return null;
        const parsed = captureJobPayloadSchema.safeParse(claimed.payload);
        if (!parsed.success) {
          queue.fail(
            claimed.id,
            workerId,
            `The job's payload does not match this version of ArtSCII (${parsed.error.issues[0]?.message ?? 'invalid'}).`,
          );
          continue;
        }
        const { outputId, plan: jobPlan } = parsed.data;
        if (!(await resolver.resolve(outputId))) {
          queue.fail(
            claimed.id,
            workerId,
            `Output ${outputId} has no index.html under DATA_DIR any more, so there is nothing to capture.`,
          );
          continue;
        }
        const { path: renderPath } = signer.sign(outputId);
        return {
          jobId: claimed.id,
          outputId,
          renderUrl: `${renderOrigin}${renderPath}`,
          leaseExpiresAt: claimed.leaseExpiresAt,
          attempts: claimed.attempts,
          heartbeatMs: JOB_HEARTBEAT_MS,
          plan: jobPlan,
        };
      }
    },

    complete(jobId, request) {
      if (!JOB_ID_PATTERN.test(jobId)) return { ok: false, status: 404, error: `No job ${jobId}.` };
      const info = queue.get(jobId);
      const payload = info && payloadOf(jobId);
      if (!info || !payload) return { ok: false, status: 404, error: `No capture job ${jobId}.` };
      const at = now().toISOString();
      if (
        info.status !== 'claimed' ||
        info.claimedBy !== request.workerId ||
        info.leaseExpiresAt === null ||
        info.leaseExpiresAt <= at
      ) {
        return {
          ok: false,
          status: 409,
          error: `Job ${jobId} is not held by ${request.workerId} (it is ${info.status}); drop this capture.`,
        };
      }
      const checked = checkFiles(payload.plan, request.files);
      if (!checked.ok) return { ok: false, status: 400, error: checked.error };

      const row = outputPath.get(payload.outputId);
      const indexFile = row && resolveOutputPath(dataDir, row.path);
      if (!row || !indexFile) {
        return { ok: false, status: 404, error: `Output ${payload.outputId} is gone.` };
      }
      const relativeDir = [path.posix.dirname(row.path), CAPTURES_DIR, jobId].join('/');
      const dir = path.join(path.dirname(indexFile), CAPTURES_DIR, jobId);

      // A folder of this job already exists only after a crash between writing and recording; captures are
      // never overwritten, so the job fails and the folder stays for a look.
      mkdirSync(path.dirname(dir), { recursive: true });
      try {
        mkdirSync(dir);
      } catch (err) {
        if (err instanceof Error && 'code' in err && err.code === 'EEXIST') {
          queue.fail(
            jobId,
            request.workerId,
            `${relativeDir} already exists from an earlier attempt; captures are never overwritten. Remove the folder and queue a new capture.`,
          );
          return { ok: false, status: 409, error: `${relativeDir} already exists.` };
        }
        throw err;
      }
      try {
        for (const file of checked.files) {
          writeFileSync(path.join(dir, file.name), file.data, { flag: 'wx' });
        }
        db.transaction(() => {
          const viewport = `${payload.plan.viewport.width}x${payload.plan.viewport.height}`;
          for (const file of checked.files) {
            insert.run({
              id: ulid(),
              outputId: payload.outputId,
              jobId,
              kind: file.kind,
              viewport,
              width: file.width,
              height: file.height,
              durationMs: file.durationMs,
              path: `${relativeDir}/${file.name}`,
              bytes: file.data.length,
              sha256: createHash('sha256').update(file.data).digest('hex'),
              createdAt: at,
            });
          }
          const done = queue.complete(jobId, request.workerId);
          if (!done.ok) throw new Error(done.reason);
        })();
      } catch (err) {
        rmSync(dir, { recursive: true, force: true });
        if (err instanceof Error && !('code' in err)) {
          return { ok: false, status: 409, error: err.message };
        }
        throw err;
      }
      return { ok: true, captures: byJob.all(jobId).map(toInfo) };
    },

    fail(jobId, workerId, error, retry) {
      if (!isCaptureJob(jobId)) return { ok: false, reason: `No capture job ${jobId}.` };
      return retry ? queue.release(jobId, workerId, error) : queue.fail(jobId, workerId, error);
    },

    // The holder checks are the queue's; this API only reaches capture jobs, never a run job.
    heartbeat(jobId, workerId) {
      if (!isCaptureJob(jobId)) return { ok: false, reason: `No capture job ${jobId}.` };
      return queue.heartbeat(jobId, workerId);
    },

    list(outputId) {
      return byOutput.all(outputId).map(toInfo);
    },
  };
}
