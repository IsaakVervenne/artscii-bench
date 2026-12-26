import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CAPTURE_CLAIM_PATH,
  CAPTURE_JOB_KIND,
  MAX_CAPTURE_FILE_BYTES,
  REALTIME_CAPTURE_PLAN,
  captureJobApiPath,
  outputCapturesApiPath,
  type CaptureClaimResponse,
  type CaptureCompleteRequest,
  type CaptureInfo,
} from '@artscii/shared/captures';
import { STATE_CHANGE_HEADERS } from '@artscii/shared/security';
import { runPayload } from '../jobs/test-helpers.ts';
import { captureTestServer, pngHeader, type CaptureTestServer } from './test-helpers.ts';

const RENDER_ORIGIN = 'http://127.0.0.1:8788';
const DOC = '<!DOCTYPE html><html><head><title>t</title></head><body>tulip</body></html>';
const plan = REALTIME_CAPTURE_PLAN;

function upload(
  workerId: string,
  overrides: Partial<CaptureCompleteRequest> = {},
): CaptureCompleteRequest {
  const png = (w: number, h: number) => pngHeader(w, h).toString('base64');
  return {
    workerId,
    blockedRequests: 0,
    files: [
      { kind: 'thumb', atMs: 5010, plannedMs: 5000, pngBase64: png(320, 180) },
      { kind: 'still', atMs: 1003, plannedMs: 1000, pngBase64: png(1280, 720) },
      { kind: 'still', atMs: 5010, plannedMs: 5000, pngBase64: png(1280, 720) },
      { kind: 'contact-sheet', atMs: 8020, plannedMs: 8020, pngBase64: png(1320, 384) },
    ],
    ...overrides,
  };
}

describe('capture store', () => {
  let server: CaptureTestServer;

  beforeEach(async () => {
    server = await captureTestServer({ renderOrigin: RENDER_ORIGIN });
  });
  afterEach(async () => {
    await server.cleanup();
  });

  const captureJobs = () =>
    server.db
      .prepare(`SELECT id, status, payload_json FROM job WHERE kind = ? ORDER BY id`)
      .all(CAPTURE_JOB_KIND) as { id: string; status: string; payload_json: string }[];

  it('queues one capture job per counted output, once, with the plan it will run', async () => {
    const a = await server.addOutput(DOC);
    const b = await server.addOutput(DOC.replace('tulip', 'rose'));
    const flagged = await server.addOutput(DOC.replace('tulip', 'mistake'));
    server.db
      .prepare(
        `UPDATE run SET flagged_at = '2026-11-27T10:00:00.000Z' WHERE id = (SELECT run_id FROM output WHERE id = ?)`,
      )
      .run(flagged);

    expect(server.store.enqueueMissing()).toHaveLength(2);
    expect(server.store.enqueueMissing()).toHaveLength(0);
    const payloads = captureJobs().map((j) => JSON.parse(j.payload_json));
    expect(payloads.map((p) => p.outputId).sort()).toEqual([a, b].sort());
    expect(payloads[0].plan).toEqual(plan);
  });

  it('hands out a signed render URL for the output on claim', async () => {
    const outputId = await server.addOutput(DOC);
    const job = await server.store.claim('worker-1');
    expect(job).toMatchObject({ outputId, attempts: 1, plan });
    const url = new URL(job!.renderUrl);
    expect(url.origin).toBe(RENDER_ORIGIN);
    expect(url.pathname).toBe(`/o/${outputId}/`);
    expect(
      server.signer.verify(outputId, url.searchParams.get('exp'), url.searchParams.get('sig')),
    ).toEqual({ ok: true });
    expect(await server.store.claim('worker-2')).toBeNull();
  });

  it('stores the files under the output folder and records one row each', async () => {
    const outputId = await server.addOutput(DOC);
    const job = (await server.store.claim('worker-1'))!;
    const result = server.store.complete(job.jobId, upload('worker-1'));
    expect(result.ok).toBe(true);

    const rows = server.store.list(outputId);
    expect(rows.map((r) => path.posix.basename(r.path)).sort()).toEqual([
      'contact-sheet.png',
      'still-01s.png',
      'still-05s.png',
      'thumb.png',
    ]);
    const outputPath = (
      server.db.prepare('SELECT path FROM output WHERE id = ?').get(outputId) as { path: string }
    ).path;
    const folder = `${path.posix.dirname(outputPath)}/captures/${job.jobId}`;
    for (const row of rows) {
      expect(row).toMatchObject({
        outputId,
        jobId: job.jobId,
        viewport: '1280x720',
        clock: 'realtime',
      });
      expect(path.posix.dirname(row.path)).toBe(folder);
      expect(readFileSync(path.join(server.dataDir, row.path)).length).toBe(row.bytes);
    }
    expect(rows.find((r) => r.kind === 'thumb')).toMatchObject({
      width: 320,
      height: 180,
      durationMs: 5010,
    });
    expect(rows.find((r) => r.path.endsWith('still-01s.png'))).toMatchObject({ durationMs: 1003 });
    expect(rows.find((r) => r.kind === 'contact-sheet')).toMatchObject({
      width: 1320,
      durationMs: 8020,
    });
    expect(server.queue.get(job.jobId)?.status).toBe('done');

    // The job is done, so the same upload again is refused and changes nothing.
    const again = server.store.complete(job.jobId, upload('worker-1'));
    expect(again).toMatchObject({ ok: false, status: 409 });
    expect(server.store.list(outputId)).toHaveLength(4);
    // And the output is never queued again.
    expect(server.store.enqueueMissing()).toHaveLength(0);
  });

  it('refuses uploads that do not match the plan, and writes nothing', async () => {
    const outputId = await server.addOutput(DOC);
    const job = (await server.store.claim('worker-1'))!;
    const files = upload('worker-1').files;
    const cases: [string, CaptureCompleteRequest, RegExp][] = [
      [
        'missing still',
        upload('worker-1', { files: files.filter((f) => f.plannedMs !== 1000) }),
        /still-01s/,
      ],
      [
        'not a png',
        upload('worker-1', {
          files: files.map((f) => (f.kind === 'thumb' ? { ...f, pngBase64: 'aGVsbG8=' } : f)),
        }),
        /not a PNG/,
      ],
      [
        'unplanned still',
        upload('worker-1', { files: [...files, { ...files[1]!, plannedMs: 3000 }] }),
        /3000 ms/,
      ],
      [
        'wrong still size',
        upload('worker-1', {
          files: files.map((f) =>
            f.kind === 'still' ? { ...f, pngBase64: pngHeader(640, 360).toString('base64') } : f,
          ),
        }),
        /viewport/,
      ],
    ];
    for (const [name, body, message] of cases) {
      const result = server.store.complete(job.jobId, body);
      expect(result, name).toMatchObject({ ok: false, status: 400 });
      if (!result.ok) expect(result.error, name).toMatch(message);
    }
    expect(server.store.list(outputId)).toEqual([]);
    expect(server.queue.get(job.jobId)?.status).toBe('claimed');
  });

  it('refuses a worker that does not hold the job', async () => {
    await server.addOutput(DOC);
    const job = (await server.store.claim('worker-1'))!;
    expect(server.store.complete(job.jobId, upload('worker-2'))).toMatchObject({
      ok: false,
      status: 409,
    });
    expect(server.store.heartbeat(job.jobId, 'worker-2').ok).toBe(false);
    expect(server.store.heartbeat(job.jobId, 'worker-1').ok).toBe(true);
  });

  it('never overwrites a captures folder left by an earlier attempt', async () => {
    const outputId = await server.addOutput(DOC);
    const job = (await server.store.claim('worker-1'))!;
    const outputPath = (
      server.db.prepare('SELECT path FROM output WHERE id = ?').get(outputId) as { path: string }
    ).path;
    const dir = path.join(server.dataDir, path.dirname(outputPath), 'captures', job.jobId);
    mkdirSync(dir, { recursive: true });

    const result = server.store.complete(job.jobId, upload('worker-1'));
    expect(result).toMatchObject({ ok: false, status: 409 });
    expect(existsSync(dir)).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
    expect(server.queue.get(job.jobId)).toMatchObject({ status: 'failed' });
    expect(server.queue.get(job.jobId)?.error).toMatch(/never overwritten/);
  });

  it('gives a job back on a worker fault and fails it on an output fault', async () => {
    await server.addOutput(DOC);
    await server.addOutput(DOC.replace('tulip', 'rose'));
    const first = (await server.store.claim('worker-1'))!;
    expect(server.store.fail(first.jobId, 'worker-1', 'Chromium would not start', true).ok).toBe(
      true,
    );
    expect(server.queue.get(first.jobId)?.status).toBe('queued');

    const again = (await server.store.claim('worker-1'))!;
    expect(again.jobId).toBe(first.jobId);
    expect(again.attempts).toBe(2);
    expect(server.store.fail(again.jobId, 'worker-1', 'endless loop', false).ok).toBe(true);
    expect(server.queue.get(again.jobId)).toMatchObject({
      status: 'failed',
      error: 'endless loop',
    });
  });

  it('fails a job whose output file is gone, and moves on', async () => {
    const outputId = await server.addOutput(DOC);
    const other = await server.addOutput(DOC.replace('tulip', 'rose'));
    const outputPath = (
      server.db.prepare('SELECT path FROM output WHERE id = ?').get(outputId) as { path: string }
    ).path;
    server.db
      .prepare('UPDATE output SET path = ? WHERE id = ?')
      .run(`${outputPath}.gone`, outputId);
    const job = await server.store.claim('worker-1');
    expect(job?.outputId).toBe(other);
    // Both jobs were queued in the same millisecond, so either may come first; the next claim reaches the other.
    expect(await server.store.claim('worker-2')).toBeNull();
    const failed = captureJobs().find((j) => JSON.parse(j.payload_json).outputId === outputId)!;
    expect(failed.status).toBe('failed');
  });

  it('does not queue a failed output again', async () => {
    await server.addOutput(DOC);
    const job = (await server.store.claim('worker-1'))!;
    expect(server.store.fail(job.jobId, 'worker-1', 'endless loop', false).ok).toBe(true);
    expect(server.store.enqueueMissing()).toEqual([]);
    expect(await server.store.claim('worker-1')).toBeNull();
    expect(captureJobs()).toHaveLength(1);
  });

  it('refuses a job id that is not one, and a file over the size limit', async () => {
    const outputId = await server.addOutput(DOC);
    const job = (await server.store.claim('worker-1'))!;
    for (const bad of ['../../etc', `${job.jobId}/..`, `..%2F${job.jobId}`]) {
      expect(server.store.complete(bad, upload('worker-1')), bad).toMatchObject({
        ok: false,
        status: 404,
      });
    }
    const huge = Buffer.concat([
      pngHeader(1280, 720),
      Buffer.alloc(MAX_CAPTURE_FILE_BYTES),
    ]).toString('base64');
    const result = server.store.complete(
      job.jobId,
      upload('worker-1', {
        files: upload('worker-1').files.map((f) =>
          f.kind === 'contact-sheet' ? { ...f, pngBase64: huge } : f,
        ),
      }),
    );
    expect(result).toMatchObject({ ok: false, status: 400 });
    if (!result.ok) expect(result.error).toMatch(/larger than/);
    expect(server.store.list(outputId)).toEqual([]);
    expect(server.queue.get(job.jobId)?.status).toBe('claimed');
  });

  it('does not let the capture API touch a run job', () => {
    const runJob = server.queue.enqueueRun(runPayload());
    const claimed = server.queue.claimRun('runner-1', 'notebook')!;
    expect(claimed.jobId).toBe(runJob);
    expect(server.store.heartbeat(runJob, 'runner-1').ok).toBe(false);
    expect(server.store.fail(runJob, 'runner-1', 'no', false).ok).toBe(false);
    expect(server.store.complete(runJob, upload('runner-1'))).toMatchObject({
      ok: false,
      status: 404,
    });
    expect(server.queue.get(runJob)?.status).toBe('claimed');
  });
});

describe('capture routes', () => {
  let server: CaptureTestServer;

  beforeEach(async () => {
    server = await captureTestServer({ renderOrigin: RENDER_ORIGIN });
  });
  afterEach(async () => {
    await server.cleanup();
  });

  const post = (
    url: string,
    payload: object,
    headers: Record<string, string> = { ...STATE_CHANGE_HEADERS },
  ) => server.app.inject({ method: 'POST', url, headers, payload });

  it('needs the state-change header, like every POST', async () => {
    await server.addOutput(DOC);
    const res = await post(CAPTURE_CLAIM_PATH, { workerId: 'w' }, {});
    expect(res.statusCode).toBe(403);
    expect(server.queue.get(server.store.enqueueMissing()[0]!)?.status).toBe('queued');
  });

  it('claims, renews, completes and lists over HTTP', async () => {
    const outputId = await server.addOutput(DOC);
    const claim = await post(CAPTURE_CLAIM_PATH, { workerId: 'w-1' });
    expect(claim.statusCode).toBe(200);
    expect(claim.headers['cache-control']).toBe('no-store');
    const job = claim.json<CaptureClaimResponse>().job!;
    expect(job.outputId).toBe(outputId);

    expect(
      (await post(captureJobApiPath(job.jobId, 'heartbeat'), { workerId: 'w-1' })).statusCode,
    ).toBe(200);
    expect(
      (await post(captureJobApiPath(job.jobId, 'heartbeat'), { workerId: 'w-2' })).statusCode,
    ).toBe(409);
    expect(
      (await post(captureJobApiPath(job.jobId, 'complete'), { workerId: 'w-1' })).statusCode,
    ).toBe(400);
    const done = await post(captureJobApiPath(job.jobId, 'complete'), upload('w-1'));
    expect(done.statusCode).toBe(200);

    const list = await server.app.inject({ method: 'GET', url: outputCapturesApiPath(outputId) });
    expect(list.statusCode).toBe(200);
    expect(list.json<{ captures: CaptureInfo[] }>().captures).toHaveLength(4);

    const empty = await post(CAPTURE_CLAIM_PATH, { workerId: 'w-1' });
    expect(empty.json<CaptureClaimResponse>()).toEqual({ job: null });
  });

  it('refuses a malformed worker id', async () => {
    const res = await post(CAPTURE_CLAIM_PATH, { workerId: '../etc' });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toMatch(/workerId/);
  });
});
