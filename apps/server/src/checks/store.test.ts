import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CHECK_CLAIM_PATH,
  CHECK_JOB_KIND,
  CHECKS_RERUN_STALE_PATH,
  DEFAULT_CHECK_PLAN,
  RUNTIME_CHECK_IDS,
  STATIC_CHECK_IDS,
  checkJobApiPath,
  outputChecksApiPath,
  outputChecksRerunPath,
  type CheckCompleteRequest,
  type CheckId,
  type CheckResultUpload,
  type OutputChecks,
} from '@artscii/shared/checks';
import { STATE_CHANGE_HEADERS } from '@artscii/shared/security';
import { failedHardCheck } from './store.ts';
import { checkTestServer, type CheckTestServer } from './test-helpers.ts';

const RENDER_ORIGIN = 'http://127.0.0.1:8788';
const DOC = '<!DOCTYPE html><html><head><title>t</title></head><body>tulip</body></html>';
const EXTERNAL =
  '<!DOCTYPE html><html><head><script src="https://cdn.example/x.js"></script></head></html>';

/** The input checks apply only to their own tiers, so a `tulip-bloom` (animated) job skips both. */
const ANIMATED_SKIP: CheckId[] = ['interaction', 'media-input'];

function results(
  skip: readonly CheckId[] = ANIMATED_SKIP,
  over: Partial<Record<CheckId, Partial<CheckResultUpload>>> = {},
): CheckResultUpload[] {
  return RUNTIME_CHECK_IDS.filter((id) => !skip.includes(id)).map((id) => ({
    checkId: id,
    checkerVersion: 1,
    status: 'pass',
    value: 1,
    details: {},
    ...over[id],
  }));
}

function request(workerId: string, list: CheckResultUpload[] = results()): CheckCompleteRequest {
  return { workerId, measuredOn: 'capture-host', results: list };
}

describe('check store', () => {
  let server: CheckTestServer;

  beforeEach(async () => {
    server = await checkTestServer({ renderOrigin: RENDER_ORIGIN });
  });
  afterEach(async () => {
    await server.cleanup();
  });

  const rows = (outputId: string) =>
    server.db
      .prepare(
        `SELECT check_id, checker_version, status, value, measured_on, job_id FROM check_result
         WHERE output_id = ? ORDER BY check_id, created_at, id`,
      )
      .all(outputId) as {
      check_id: string;
      checker_version: number;
      status: string;
      value: number | null;
      measured_on: string | null;
      job_id: string | null;
    }[];
  const checkJobs = () =>
    server.db
      .prepare(`SELECT id, status, payload_json FROM job WHERE kind = ? ORDER BY created_at, id`)
      .all(CHECK_JOB_KIND) as { id: string; status: string; payload_json: string }[];
  const flag = (outputId: string) =>
    server.db
      .prepare(
        `UPDATE run SET flagged_at = '2026-12-01T10:00:00.000Z' WHERE id = (SELECT run_id FROM output WHERE id = ?)`,
      )
      .run(outputId);

  it('runs the static checks once per counted output, flagged runs left out', async () => {
    const clean = await server.addOutput(DOC);
    const external = await server.addOutput(EXTERNAL);
    const flagged = await server.addOutput(DOC.replace('tulip', 'mistake'));
    flag(flagged);

    expect(server.checks.sweepStatic().sort()).toEqual([clean, external].sort());
    expect(server.checks.sweepStatic()).toEqual([]);
    expect(rows(flagged)).toEqual([]);
    expect(rows(clean).map((r) => `${r.check_id} ${r.status}`)).toEqual([
      'no-navigation pass',
      'single-file pass',
      'size pass',
    ]);
    const single = rows(external).find((r) => r.check_id === 'single-file')!;
    expect(single).toMatchObject({ status: 'fail', value: 1, measured_on: null, job_id: null });
  });

  it('queues one check job per counted output with the n/a checks of its tier skipped', async () => {
    const animated = await server.addOutput(DOC);
    const still = await server.addOutput(DOC, 'owl-at-dusk');
    const flagged = await server.addOutput(DOC);
    flag(flagged);

    expect(server.checks.enqueueMissing()).toHaveLength(2);
    expect(server.checks.enqueueMissing()).toHaveLength(0);
    const plans = Object.fromEntries(
      checkJobs().map((j) => {
        const p = JSON.parse(j.payload_json) as { outputId: string; plan: { skip: string[] } };
        return [p.outputId, p.plan];
      }),
    );
    expect(Object.keys(plans).sort()).toEqual([animated, still].sort());
    expect(plans[animated]).toEqual({ ...DEFAULT_CHECK_PLAN, skip: ANIMATED_SKIP });
    expect(plans[still]!.skip).toEqual(['animates', ...ANIMATED_SKIP]);
  });

  it('hands out a signed render URL and the plan on claim', async () => {
    const outputId = await server.addOutput(DOC);
    const job = await server.checks.claim('worker-1');
    expect(job).toMatchObject({ outputId, attempts: 1, plan: { skip: ANIMATED_SKIP } });
    const url = new URL(job!.renderUrl);
    expect(url.origin).toBe(RENDER_ORIGIN);
    expect(url.pathname).toBe(`/o/${outputId}/`);
    expect(url.searchParams.get('sig')).toMatch(/^[\w-]{43}$/);
    expect(await server.checks.claim('worker-2')).toBeNull();
  });

  it('stores the results with measured_on and the skipped checks as n/a', async () => {
    const outputId = await server.addOutput(DOC, 'owl-at-dusk');
    const job = (await server.checks.claim('worker-1'))!;
    const stored = server.checks.complete(
      job.jobId,
      request(
        'worker-1',
        results(['animates', ...ANIMATED_SKIP], { fps: { status: 'warn', value: 12 } }),
      ),
    );
    expect(stored.ok).toBe(true);

    const byCheck = Object.fromEntries(rows(outputId).map((r) => [r.check_id, r]));
    expect(byCheck.fps).toMatchObject({ status: 'warn', value: 12, measured_on: 'capture-host' });
    expect(byCheck.animates).toMatchObject({
      status: 'n/a',
      value: null,
      measured_on: null,
      job_id: job.jobId,
    });
    expect(checkJobs()[0]!.status).toBe('done');
  });

  it('refuses results that do not match the job, and writes nothing', async () => {
    const outputId = await server.addOutput(DOC, 'owl-at-dusk');
    const job = (await server.checks.claim('worker-1'))!;
    const refuse = (list: CheckResultUpload[], status: number, message: RegExp) => {
      const r = server.checks.complete(job.jobId, request('worker-1', list));
      expect(r).toMatchObject({ ok: false, status });
      expect(r.ok ? '' : r.error).toMatch(message);
    };
    const skip: CheckId[] = ['animates', ...ANIMATED_SKIP];
    refuse(results([]), 400, /animates is not planned/);
    refuse(results([...skip, 'memory']), 400, /Missing memory/);
    refuse(results(skip, { renders: { checkerVersion: 2 } }), 400, /version 2/);
    refuse(results(skip, { renders: { status: 'n/a' } }), 400, /cannot be n\/a/);
    refuse(results(skip, { fps: { status: 'fail' } }), 400, /never fails/);
    refuse([...results(skip), results(skip)[0]!], 400, /sent twice/);
    expect(rows(outputId)).toEqual([]);
    expect(server.checks.complete(job.jobId, request('worker-1', results(skip))).ok).toBe(true);
  });

  it('refuses a worker that does not hold the job', async () => {
    await server.addOutput(DOC);
    const job = (await server.checks.claim('worker-1'))!;
    expect(server.checks.complete(job.jobId, request('worker-2'))).toMatchObject({
      ok: false,
      status: 409,
    });
    expect(server.checks.complete('nope', request('worker-1'))).toMatchObject({
      ok: false,
      status: 404,
    });
    expect(server.checks.heartbeat(job.jobId, 'worker-2').ok).toBe(false);
    expect(server.checks.heartbeat(job.jobId, 'worker-1').ok).toBe(true);
  });

  it('lists the newest result per check, its history and the failed hard checks', async () => {
    const outputId = await server.addOutput(EXTERNAL);
    server.checks.sweepStatic();
    const job = (await server.checks.claim('worker-1'))!;
    server.checks.complete(
      job.jobId,
      request('worker-1', results(ANIMATED_SKIP, { renders: { status: 'fail', value: 0 } })),
    );
    const list = server.checks.list(outputId)!;
    expect(list.current.map((r) => r.checkId)).toEqual([...STATIC_CHECK_IDS, ...RUNTIME_CHECK_IDS]);
    expect(list.hardFailures.sort()).toEqual(['renders', 'single-file']);
    expect(list.history).toHaveLength(STATIC_CHECK_IDS.length + RUNTIME_CHECK_IDS.length);
    expect(list.current.every((r) => !r.stale)).toBe(true);
    expect(list.job).toMatchObject({ id: job.jobId, status: 'done' });
    expect(server.checks.list('01J00000000000000000000000')).toBeNull();
  });

  it('re-runs add rows and keep the old ones; one open job per output', async () => {
    const outputId = await server.addOutput(DOC);
    server.checks.sweepStatic();
    const first = server.checks.rerun(outputId)!;
    expect(first.staticResults).toBe(STATIC_CHECK_IDS.length);
    expect(first.queuedJobs).toHaveLength(1);
    expect(server.checks.rerun(outputId)!.queuedJobs).toEqual([]);
    expect(rows(outputId).filter((r) => r.check_id === 'size')).toHaveLength(3);
    expect(server.checks.rerun('01J00000000000000000000000')).toBeNull();
  });

  it('re-runs stale or missing runtime results, after a check job failed for good', async () => {
    const outputId = await server.addOutput(DOC);
    const job = (await server.checks.claim('worker-1'))!;
    server.checks.fail(job.jobId, 'worker-1', 'the piece hung', false);
    expect(server.checks.enqueueMissing()).toEqual([]);

    const stale = server.checks.rerunStale();
    expect(stale.staticResults).toBe(STATIC_CHECK_IDS.length);
    expect(stale.queuedJobs).toHaveLength(1);
    // The new job is open, so a second pass queues nothing more.
    expect(server.checks.rerunStale().queuedJobs).toEqual([]);
    expect(server.checks.list(outputId)!.job).toMatchObject({ status: 'queued' });
  });

  it('flags an output for the default leaderboard by its newest hard result only', async () => {
    const external = await server.addOutput(EXTERNAL);
    await server.addOutput(DOC);
    server.checks.sweepStatic();
    const flaggedIds = () =>
      (
        server.db
          .prepare(`SELECT o.id FROM output o WHERE ${failedHardCheck('o')} ORDER BY o.id`)
          .all() as { id: string }[]
      ).map((r) => r.id);
    expect(flaggedIds()).toEqual([external]);

    // A newer passing result of the same check clears it; the failed row stays in the history.
    server.db
      .prepare(
        `INSERT INTO check_result (id, output_id, check_id, checker_version, status, value, details_json, created_at)
         VALUES ('ZZZZZZZZZZZZZZZZZZZZZZZZZZ', ?, 'single-file', 1, 'pass', 0, '{}', '2999-01-01T00:00:00.000Z')`,
      )
      .run(external);
    expect(flaggedIds()).toEqual([]);
    expect(() => failedHardCheck('o; DROP TABLE output')).toThrow(/alias/);
  });
});

describe('check routes', () => {
  let server: CheckTestServer;

  beforeEach(async () => {
    server = await checkTestServer({ renderOrigin: RENDER_ORIGIN });
  });
  afterEach(async () => {
    await server.cleanup();
  });

  const post = (url: string, payload: unknown, headers = STATE_CHANGE_HEADERS) =>
    server.app.inject({ method: 'POST', url, headers: { ...headers }, payload: payload as object });

  it('runs a whole job over HTTP and serves the results', async () => {
    const outputId = await server.addOutput(DOC);
    const claim = await post(CHECK_CLAIM_PATH, { workerId: 'w1' });
    expect(claim.statusCode).toBe(200);
    const { job } = claim.json<{ job: { jobId: string } }>();
    expect(
      (await post(checkJobApiPath(job.jobId, 'heartbeat'), { workerId: 'w1' })).statusCode,
    ).toBe(200);
    const done = await post(checkJobApiPath(job.jobId, 'complete'), request('w1'));
    expect(done.statusCode).toBe(200);
    const again = await post(checkJobApiPath(job.jobId, 'complete'), request('w1'));
    expect(again.statusCode).toBe(409);

    const res = await server.app.inject({ method: 'GET', url: outputChecksApiPath(outputId) });
    expect(res.statusCode).toBe(200);
    const body = res.json<OutputChecks>();
    expect(body.current.filter((r) => r.measuredOn === 'capture-host')).toHaveLength(
      RUNTIME_CHECK_IDS.length - ANIMATED_SKIP.length,
    );
    expect(
      (await server.app.inject({ method: 'GET', url: outputChecksApiPath('not-an-id') }))
        .statusCode,
    ).toBe(404);
  });

  it('refuses a bad body and a write without the state-change header', async () => {
    await server.addOutput(DOC);
    expect((await post(CHECK_CLAIM_PATH, { workerId: 'a b' })).statusCode).toBe(400);
    expect((await post(CHECK_CLAIM_PATH, { workerId: 'w1' }, {})).statusCode).toBe(403);
    expect((await post(CHECKS_RERUN_STALE_PATH, {})).statusCode).toBe(200);
  });

  it('re-runs one output on request', async () => {
    const outputId = await server.addOutput(DOC);
    const res = await post(outputChecksRerunPath(outputId), {});
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ staticResults: STATIC_CHECK_IDS.length });
    expect((await post(outputChecksRerunPath('01J00000000000000000000000'), {})).statusCode).toBe(
      404,
    );
  });
});
