import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EXPORT_CLAIM_PATH,
  EXPORT_JOB_KIND,
  EXPORTS_PATH,
  clipDownloadPath,
  exportJobApiPath,
  exportJobPayloadSchema,
  outputExportApiPath,
  outputExportJobsApiPath,
  type ExportClaimResponse,
  type ExportClipResponse,
  type ExportView,
} from '@artscii/shared/exports';
import { STATE_CHANGE_HEADERS } from '@artscii/shared/security';
import { captureTestServer, type CaptureTestServer } from '../captures/test-helpers.ts';
import { createStoredOutputResolver } from '../outputs/resolver.ts';
import { exportRoutes } from './routes.ts';
import { EXPORTS_DIR, STAGING_DIR, createExportStore } from './store.ts';
import { fakeGif, fakeMp4 } from './test-clips.ts';

const RENDER = 'http://render.test:8788';
const PAGE =
  '<!DOCTYPE html><html><head><title>t</title></head><body><canvas></canvas></body></html>';
const W = 'export-test';

let server: CaptureTestServer;
let clock: Date;

beforeEach(async () => {
  clock = new Date('2026-12-02T10:00:00.000Z');
  server = await captureTestServer({ renderOrigin: RENDER, now: () => clock });
  const store = createExportStore({
    db: server.db,
    dataDir: server.dataDir,
    queue: server.queue,
    signer: server.signer,
    resolver: createStoredOutputResolver(server.db, server.dataDir),
    renderOrigin: RENDER,
    now: () => clock,
  });
  exportRoutes(server.app, { store });
});

afterEach(async () => {
  await server.cleanup();
});

const post = (
  url: string,
  payload: unknown,
  headers: Record<string, string> = STATE_CHANGE_HEADERS,
) => server.app.inject({ method: 'POST', url, headers, payload: payload as object });

async function requestExport(outputId: string, body: object = {}) {
  return post(outputExportJobsApiPath(outputId), {
    kinds: ['tiktok', 'gif'],
    durationS: 3,
    titleCard: true,
    ...body,
  });
}

async function claim() {
  const res = await post(EXPORT_CLAIM_PATH, { workerId: W });
  expect(res.statusCode).toBe(200);
  return res.json<ExportClaimResponse>().job!;
}

const upload = (jobId: string, kind: string, data: Buffer, workerId = W) =>
  post(exportJobApiPath(jobId, 'clips'), {
    workerId,
    kind,
    durationMs: 3000,
    dataBase64: data.toString('base64'),
  });

describe('asking for an export', () => {
  it('queues one export job with the plan fixed from the prompt and the target', async () => {
    const outputId = await server.addOutput(PAGE);
    const res = await requestExport(outputId);
    expect(res.statusCode).toBe(201);
    const { jobId } = res.json<{ jobId: string }>();
    const job = server.queue.get(jobId)!;
    expect(job.kind).toBe(EXPORT_JOB_KIND);
    const row = server.db.prepare('SELECT payload_json FROM job WHERE id = ?').get(jobId) as {
      payload_json: string;
    };
    const payload = exportJobPayloadSchema.parse(JSON.parse(row.payload_json));
    const target = server.db.prepare('SELECT label FROM target').get() as { label: string };
    expect(payload.outputId).toBe(outputId);
    // Kinds in a fixed order, whatever order the request used.
    expect(payload.plan.kinds).toEqual(['gif', 'tiktok']);
    expect(payload.plan.durationMs).toBe(3000);
    expect(payload.plan.titleCard).toEqual({ title: 'Tulip bloom', subtitle: target.label });
    expect(payload.plan.timeoutMs).toBeGreaterThan(30_000);
  });

  it('leaves the title card out when it is off', async () => {
    const outputId = await server.addOutput(PAGE);
    await requestExport(outputId, { titleCard: false });
    const job = await claim();
    expect(job.plan.titleCard).toBeNull();
  });

  it('refuses a second export while one is queued or recording', async () => {
    const outputId = await server.addOutput(PAGE);
    expect((await requestExport(outputId)).statusCode).toBe(201);
    const again = await requestExport(outputId);
    expect(again.statusCode).toBe(409);
    expect(again.json<{ error: string }>().error).toMatch(/already queued or recording/);
  });

  it.each([
    [{ kinds: [] }],
    [{ kinds: ['webm'] }],
    [{ kinds: ['gif', 'gif'] }],
    [{ durationS: 0 }],
    [{ durationS: 31 }],
    [{ durationS: 2.5 }],
    [{ outputPath: '../../etc' }],
  ])('refuses a bad request %j', async (body) => {
    const outputId = await server.addOutput(PAGE);
    const res = await requestExport(outputId, body);
    expect(res.statusCode).toBe(400);
    expect(server.db.prepare(`SELECT count(*) AS n FROM job WHERE kind = 'export'`).get()).toEqual({
      n: 0,
    });
  });

  it('answers 404 for an output that does not exist or an id that is not one', async () => {
    expect((await requestExport('01KAAAAAAAAAAAAAAAAAAAAAAA')).statusCode).toBe(404);
    expect((await requestExport('..%2F..%2Fetc')).statusCode).toBe(404);
    const view = await server.app.inject({ method: 'GET', url: outputExportApiPath('nope') });
    expect(view.statusCode).toBe(404);
  });

  it('needs the state-change header', async () => {
    const outputId = await server.addOutput(PAGE);
    const res = await post(
      outputExportJobsApiPath(outputId),
      { kinds: ['gif'], durationS: 3, titleCard: false },
      {},
    );
    expect(res.statusCode).toBe(403);
  });

  it("shows the prompt's loop length as the default duration and the title card's text", async () => {
    const outputId = await server.addOutput(PAGE);
    await requestExport(outputId);
    const res = await server.app.inject({ method: 'GET', url: outputExportApiPath(outputId) });
    expect(res.statusCode).toBe(200);
    const view = res.json<ExportView>();
    expect(view.output.promptLabel).toBe('tulip-bloom@v1');
    expect(view.output.durationS).toBe(12);
    expect(view.defaultDurationS).toBe(12);
    expect(view.titleCard.title).toBe('Tulip bloom');
    expect(view.jobs).toHaveLength(1);
    expect(view.jobs[0]).toMatchObject({
      status: 'queued',
      kinds: ['gif', 'tiktok'],
      titleCard: true,
    });
    expect(view.clips).toEqual([]);
  });
});

describe('the worker side', () => {
  it('claims with a signed render URL and stores uploaded clips as capture rows in the job folder', async () => {
    const outputId = await server.addOutput(PAGE);
    await requestExport(outputId);
    const job = await claim();
    expect(job.outputId).toBe(outputId);
    expect(job.renderUrl).toMatch(new RegExp(`^${RENDER}/o/${outputId}/\\?exp=\\d+&sig=`));

    expect((await upload(job.jobId, 'gif', fakeGif(640, 360))).statusCode).toBe(200);
    expect((await upload(job.jobId, 'tiktok', fakeMp4(1080, 1920))).statusCode).toBe(200);
    const done = await post(exportJobApiPath(job.jobId, 'complete'), { workerId: W });
    expect(done.statusCode, done.body).toBe(200);

    expect(server.queue.get(job.jobId)!.status).toBe('done');
    const rows = server.db
      .prepare(
        'SELECT kind, viewport, width, height, duration_ms, clock, path FROM capture WHERE job_id = ? ORDER BY kind',
      )
      .all(job.jobId) as { kind: string; viewport: string; path: string; clock: string }[];
    expect(rows.map((r) => [r.kind, r.viewport, r.clock])).toEqual([
      ['gif', '1280x720', 'realtime'],
      ['tiktok', '1080x1920', 'realtime'],
    ]);
    expect(rows[0]).toMatchObject({ width: 640, height: 360, duration_ms: 3000 });
    expect(rows[1]).toMatchObject({ width: 1080, height: 1920 });
    for (const row of rows) {
      expect(row.path).toMatch(
        new RegExp(`/${outputId}/captures/${job.jobId}/(clip\\.gif|tiktok\\.mp4)$`),
      );
      expect(existsSync(path.join(server.dataDir, row.path))).toBe(true);
    }
    // The staging folder is gone once the job is done.
    expect(existsSync(path.join(server.dataDir, STAGING_DIR, job.jobId))).toBe(false);

    const view = (
      await server.app.inject({ method: 'GET', url: outputExportApiPath(outputId) })
    ).json<ExportView>();
    expect(view.clips.map((c) => [c.kind, c.titleCard, c.exported])).toEqual(
      expect.arrayContaining([
        ['gif', true, false],
        ['tiktok', true, false],
      ]),
    );
    expect(view.jobs[0]!.status).toBe('done');
  });

  it('checks each clip against the plan: kind, format and size', async () => {
    const outputId = await server.addOutput(PAGE);
    await requestExport(outputId, { kinds: ['tiktok'] });
    const job = await claim();
    const cases: [string, Buffer, RegExp][] = [
      ['mp4', fakeMp4(1280, 720), /did not ask for a MP4/],
      ['tiktok', fakeGif(1080, 1920), /not a MP4/],
      ['tiktok', fakeMp4(1280, 720), /1280x720, not 1080x1920/],
      ['tiktok', Buffer.from('<script>alert(1)</script>'), /not a MP4/],
    ];
    for (const [kind, data, why] of cases) {
      const res = await upload(job.jobId, kind, data);
      expect(res.statusCode, kind).toBe(400);
      expect(res.json<{ error: string }>().error).toMatch(why);
    }
    expect((await upload(job.jobId, 'tiktok', fakeMp4(1080, 1920))).statusCode).toBe(200);
    const twice = await upload(job.jobId, 'tiktok', fakeMp4(1080, 1920));
    expect(twice.statusCode).toBe(409);
  });

  it('refuses uploads and completion from a worker that does not hold the job', async () => {
    const outputId = await server.addOutput(PAGE);
    await requestExport(outputId, { kinds: ['gif'] });
    const job = await claim();
    expect((await upload(job.jobId, 'gif', fakeGif(640, 360), 'someone-else')).statusCode).toBe(
      409,
    );
    const done = await post(exportJobApiPath(job.jobId, 'complete'), { workerId: 'someone-else' });
    expect(done.statusCode).toBe(409);
    expect((await upload('../../etc', 'gif', fakeGif(640, 360))).statusCode).toBe(404);
  });

  it('refuses to complete before every clip is in', async () => {
    const outputId = await server.addOutput(PAGE);
    await requestExport(outputId);
    const job = await claim();
    await upload(job.jobId, 'gif', fakeGif(640, 360));
    const res = await post(exportJobApiPath(job.jobId, 'complete'), { workerId: W });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toMatch(/Missing 9:16 TikTok/);
  });

  it('drops the staging folder of a job whose last lease ran out', async () => {
    const outputId = await server.addOutput(PAGE);
    await requestExport(outputId);
    const job = await claim();
    await upload(job.jobId, 'gif', fakeGif(640, 360));
    expect(existsSync(path.join(server.dataDir, STAGING_DIR, job.jobId))).toBe(true);
    // The queue's own sweep fails it once it ran out of attempts; nothing tells the export store.
    server.db
      .prepare(`UPDATE job SET status = 'failed', claimed_by = NULL WHERE id = ?`)
      .run(job.jobId);
    expect(await claim()).toBeNull();
    expect(existsSync(path.join(server.dataDir, STAGING_DIR, job.jobId))).toBe(false);
  });

  it('gives a job back on a retryable failure and drops what it had staged', async () => {
    const outputId = await server.addOutput(PAGE);
    await requestExport(outputId);
    const job = await claim();
    await upload(job.jobId, 'gif', fakeGif(640, 360));
    const res = await post(exportJobApiPath(job.jobId, 'fail'), {
      workerId: W,
      error: 'ffmpeg stopped',
      retry: true,
    });
    expect(res.statusCode).toBe(200);
    expect(server.queue.get(job.jobId)!.status).toBe('queued');
    expect(existsSync(path.join(server.dataDir, STAGING_DIR, job.jobId))).toBe(false);
  });
});

describe('exports and downloads', () => {
  async function storedClip(): Promise<{ outputId: string; captureId: string; bytes: Buffer }> {
    const outputId = await server.addOutput(PAGE);
    await requestExport(outputId, { kinds: ['mp4'] });
    const job = await claim();
    const bytes = fakeMp4(1280, 720);
    await upload(job.jobId, 'mp4', bytes);
    await post(exportJobApiPath(job.jobId, 'complete'), { workerId: W });
    const view = (
      await server.app.inject({ method: 'GET', url: outputExportApiPath(outputId) })
    ).json<ExportView>();
    return { outputId, captureId: view.clips[0]!.captureId, bytes };
  }

  it('copies a clip into DATA_DIR/exports/ under a name the server builds, once', async () => {
    const { captureId, bytes } = await storedClip();
    const first = await post(EXPORTS_PATH, { captureId });
    expect(first.statusCode).toBe(200);
    const body = first.json<ExportClipResponse>();
    expect(body).toEqual({ name: `tulip-bloom-v1-mp4-${captureId}.mp4`, created: true });
    const file = path.join(server.dataDir, EXPORTS_DIR, body.name);
    expect(readFileSync(file)).toEqual(bytes);

    // Never overwritten: a changed file at that name stays as it is.
    writeFileSync(file, 'edited by hand');
    const again = await post(EXPORTS_PATH, { captureId });
    expect(again.json<ExportClipResponse>()).toEqual({ name: body.name, created: false });
    expect(readFileSync(file, 'utf8')).toBe('edited by hand');
    expect(readdirSync(path.join(server.dataDir, EXPORTS_DIR))).toEqual([body.name]);
  });

  it('marks an exported clip on the export page', async () => {
    const { outputId, captureId } = await storedClip();
    await post(EXPORTS_PATH, { captureId });
    const view = (
      await server.app.inject({ method: 'GET', url: outputExportApiPath(outputId) })
    ).json<ExportView>();
    expect(view.clips[0]).toMatchObject({
      exported: true,
      exportName: `tulip-bloom-v1-mp4-${captureId}.mp4`,
    });
  });

  it('refuses a capture id that is not one, without touching the file system', async () => {
    for (const captureId of ['../../artscii.sqlite', 'x'.repeat(26), '']) {
      expect((await post(EXPORTS_PATH, { captureId })).statusCode).toBe(400);
    }
    expect((await post(EXPORTS_PATH, { captureId: '01KAAAAAAAAAAAAAAAAAAAAAAA' })).statusCode).toBe(
      404,
    );
    expect(existsSync(path.join(server.dataDir, EXPORTS_DIR))).toBe(false);
  });

  it('downloads a clip as an attachment with its export name', async () => {
    const { captureId, bytes } = await storedClip();
    const res = await server.app.inject({ method: 'GET', url: clipDownloadPath(captureId) });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('video/mp4');
    expect(res.headers['content-disposition']).toBe(
      `attachment; filename="tulip-bloom-v1-mp4-${captureId}.mp4"`,
    );
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.rawPayload).toEqual(bytes);
  });

  it('never serves or copies a file outside DATA_DIR/outputs, even when a row points there', async () => {
    const { captureId } = await storedClip();
    mkdirSync(path.join(server.dataDir, 'secret'), { recursive: true });
    writeFileSync(path.join(server.dataDir, 'secret', 'x.mp4'), 'secret');
    server.db.prepare('UPDATE capture SET path = ? WHERE id = ?').run('secret/x.mp4', captureId);
    expect(
      (await server.app.inject({ method: 'GET', url: clipDownloadPath(captureId) })).statusCode,
    ).toBe(404);
    expect((await post(EXPORTS_PATH, { captureId })).statusCode).toBe(404);
    expect(
      (
        await server.app.inject({
          method: 'GET',
          url: '/api/clips/..%2F..%2Fartscii.sqlite/download',
        })
      ).statusCode,
    ).toBe(404);
  });

  it('serves stills through neither route: only clips', async () => {
    const outputId = await server.addOutput(PAGE);
    server.db
      .prepare(
        `INSERT INTO capture (id, output_id, job_id, kind, viewport, width, height, duration_ms, clock, path, bytes, sha256, created_at)
         VALUES ('01KBBBBBBBBBBBBBBBBBBBBBBB', ?, NULL, 'still', '1280x720', 1280, 720, 1000, 'realtime', 'outputs/x/still.png', 1, 'x', '2026-12-02')`,
      )
      .run(outputId);
    const id = '01KBBBBBBBBBBBBBBBBBBBBBBB';
    expect((await server.app.inject({ method: 'GET', url: clipDownloadPath(id) })).statusCode).toBe(
      404,
    );
    expect((await post(EXPORTS_PATH, { captureId: id })).statusCode).toBe(404);
  });
});
