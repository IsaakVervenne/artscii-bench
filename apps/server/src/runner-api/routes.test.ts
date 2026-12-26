import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  RUNNER_ARCHIVE_PENDING_PATH,
  RUNNER_CAPABILITIES_PATH,
  RUNNER_CLAIM_PATH,
  RUNNER_HELLO_PATH,
  RUNNER_JOB_ACTIONS,
  hostTokensRevokePath,
  runnerArchivePendingPath,
  runnerJobPath,
  runnerLatePath,
} from '@artscii/shared/auth';
import { LATE_NOT_THIS_HOSTS_RUN, type RunnerClaimResponse } from '@artscii/shared/runner';
import { STATE_CHANGE_HEADERS } from '@artscii/shared/security';
import { parseToken } from '../auth/secrets.ts';
import { buildFullApp, makeToken, signIn, type FullApp } from '../auth/test-helpers.ts';
import { runPayload } from '../jobs/test-helpers.ts';
import { NOT_THIS_HOSTS_JOB } from './routes.ts';
import { DOC, capability, queuedRun } from './test-helpers.ts';

let full: FullApp;
let studio: string;
let notebook: string;

beforeEach(() => {
  full = buildFullApp({ host: '0.0.0.0' });
  studio = makeToken(full.store, { kind: 'runner', label: 'mini', hostId: 'studio' });
  notebook = makeToken(full.store, { kind: 'runner', label: 'laptop', hostId: 'notebook' });
});

afterEach(async () => {
  await full.cleanup();
});

const asRunner = (token: string, url: string, payload: unknown) =>
  full.app.inject({
    method: 'POST',
    url,
    headers: { ...STATE_CHANGE_HEADERS, authorization: `Bearer ${token}` },
    payload: payload as object,
  });

const getAsRunner = (token: string, url: string) =>
  full.app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });

/** An upload body for a run job; `runId` names the run the handle claims to be for. */
const upload = (workerId: string, runId: string, hostId = 'notebook') => ({
  workerId,
  handle: {
    hostId,
    runId,
    threadId: 'thread-1',
    threadLink: null,
    turn: { ordinal: 0, t3RunId: null, requestedAt: new Date().toISOString() },
  },
  collected: { ok: true, html: DOC, extraction: 'file', warnings: [], reportedModel: null },
});

/** A valid body for each job action, so a 404 comes from the host check and not from a 400. */
function bodyFor(action: string, runId: string): object {
  switch (action) {
    case 'thread':
      return { workerId: 'w', threadId: 'thread-1', threadLink: null };
    case 'fail':
      return { workerId: 'w', error: 'x' };
    case 'release':
      return { workerId: 'w', reason: 'x' };
    case 'output':
      return upload('w', runId);
    case 'failure':
      return { handle: null, status: 'failed', error: 'x' };
    case 'metrics':
      return {
        wallMs: null,
        settledAt: null,
        limitBefore: null,
        limitAfter: null,
        stateDb: null,
        stateDbProblem: null,
      };
    case 'archive':
      return { state: 'settled', detail: null };
    default:
      return { workerId: 'w' };
  }
}

/** A queued run job for a host. */
function enqueueFor(hostId: string, runId: string): string {
  return full.queue.enqueueRun(runPayload({ hostId, runId }));
}

describe('runner routes', () => {
  it('claim only jobs of the token’s host', async () => {
    const otherHostJob = enqueueFor('notebook', '01JRUN0000000000000000000S');
    const nothing = await asRunner(studio, RUNNER_CLAIM_PATH, { workerId: 'mini-1' });
    expect(nothing.statusCode).toBe(200);
    expect(nothing.json()).toEqual({ work: null });
    expect(full.queue.get(otherHostJob)?.status).toBe('queued');

    const mine = enqueueFor('studio', '01JRUN0000000000000000000T');
    const claimed = await asRunner(studio, RUNNER_CLAIM_PATH, { workerId: 'mini-1' });
    expect(claimed.json<RunnerClaimResponse>().work).toMatchObject({
      kind: 'run',
      job: { jobId: mine, hostId: 'studio' },
    });
    const theirs = await asRunner(notebook, RUNNER_CLAIM_PATH, { workerId: 'laptop-1' });
    expect(theirs.json<RunnerClaimResponse>().work).toMatchObject({ job: { jobId: otherHostJob } });
  });

  it('cannot renew the lease of another host’s job, even with its worker id', async () => {
    const job = enqueueFor('notebook', '01JRUN0000000000000000000S');
    await asRunner(notebook, RUNNER_CLAIM_PATH, { workerId: 'laptop-1' });
    const stolen = await asRunner(studio, runnerJobPath(job, 'heartbeat'), {
      workerId: 'laptop-1',
    });
    expect(stolen.statusCode).toBe(404);
    expect(stolen.json()).toEqual({ error: NOT_THIS_HOSTS_JOB });
    // The same answer as a job that does not exist, so the token learns nothing about other hosts.
    const missing = await asRunner(
      studio,
      runnerJobPath('01KNOJOB0000000000000000000', 'heartbeat'),
      {
        workerId: 'laptop-1',
      },
    );
    expect(missing.json()).toEqual({ error: NOT_THIS_HOSTS_JOB });
    const own = await asRunner(notebook, runnerJobPath(job, 'heartbeat'), { workerId: 'laptop-1' });
    expect(own.statusCode).toBe(200);
  });

  it('reports health for the token’s host only, whatever the body says', async () => {
    const res = await asRunner(studio, RUNNER_HELLO_PATH, { t3Version: '0.9.1', healthy: true });
    expect(res.json()).toEqual({ hostId: 'studio', wantCapabilities: true });
    const hosts = full.db
      .prepare('SELECT id, t3_version, healthy FROM host WHERE id IN (?, ?) ORDER BY id')
      .all('notebook', 'studio');
    expect(hosts).toEqual([
      { id: 'notebook', t3_version: null, healthy: null },
      { id: 'studio', t3_version: '0.9.1', healthy: 1 },
    ]);
    const smuggled = await asRunner(studio, RUNNER_HELLO_PATH, {
      t3Version: '0.9.1',
      healthy: true,
      hostId: 'notebook',
    });
    expect(smuggled.statusCode).toBe(400);
  });

  it('stop working for a revoked token, one token or a whole host', async () => {
    const second = makeToken(full.store, { kind: 'runner', label: 'rotation', hostId: 'studio' });
    full.store.revokeToken(parseToken(studio)!.id);
    expect((await asRunner(studio, RUNNER_CLAIM_PATH, { workerId: 'w' })).statusCode).toBe(401);
    // Rotation: the other token of the same host still works until the host is revoked.
    expect((await asRunner(second, RUNNER_CLAIM_PATH, { workerId: 'w' })).statusCode).toBe(200);

    const cookie = await signIn(full.app, makeToken(full.store, { kind: 'ui', label: 'phone' }));
    const revoke = await full.app.inject({
      method: 'POST',
      url: hostTokensRevokePath('studio'),
      headers: { ...STATE_CHANGE_HEADERS, cookie },
    });
    expect(revoke.json()).toEqual({ revoked: 1 });
    expect((await asRunner(second, RUNNER_CLAIM_PATH, { workerId: 'w' })).statusCode).toBe(401);
    expect((await asRunner(notebook, RUNNER_CLAIM_PATH, { workerId: 'w' })).statusCode).toBe(200);
  });

  it('refuse a token in the query string', async () => {
    const res = await full.app.inject({
      method: 'POST',
      url: `${RUNNER_CLAIM_PATH}?token=${encodeURIComponent(studio)}`,
      headers: STATE_CHANGE_HEADERS,
      payload: { workerId: 'w' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('answer 404 on every job action for another host’s job', async () => {
    const { runId, jobId } = queuedRun(full.db, full.queue, 'notebook');
    await asRunner(notebook, RUNNER_CLAIM_PATH, { workerId: 'w' });
    for (const action of RUNNER_JOB_ACTIONS) {
      const url = runnerJobPath(jobId, action);
      const res =
        action === 'state'
          ? await getAsRunner(studio, url)
          : await asRunner(studio, url, bodyFor(action, runId));
      expect({ action, status: res.statusCode, body: res.json() }).toEqual({
        action,
        status: 404,
        body: { error: NOT_THIS_HOSTS_JOB },
      });
    }
    // Nothing changed for the job's own host.
    expect(full.queue.get(jobId)).toMatchObject({ status: 'claimed', claimedBy: 'w' });
    const state = await getAsRunner(notebook, runnerJobPath(jobId, 'state'));
    expect(state.json()).toEqual({ status: 'claimed', error: null });
  });

  it('hand a job queued during a long poll to the waiting claim', async () => {
    const started = Date.now();
    const waiting = asRunner(studio, RUNNER_CLAIM_PATH, { workerId: 'mini-1', waitMs: 10_000 });
    await new Promise((r) => setTimeout(r, 300));
    const jobId = enqueueFor('studio', '01JRUN0000000000000000000T');
    const res = await waiting;
    expect(res.json<RunnerClaimResponse>().work).toMatchObject({ kind: 'run', job: { jobId } });
    // The claim looks again every second, so it answers well before its wait is up.
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('end a long poll without a job once its token is revoked', async () => {
    const started = Date.now();
    const waiting = asRunner(studio, RUNNER_CLAIM_PATH, { workerId: 'mini-1', waitMs: 10_000 });
    await new Promise((r) => setTimeout(r, 300));
    full.store.revokeHost('studio');
    const jobId = enqueueFor('studio', '01JRUN0000000000000000000T');
    const res = await waiting;
    expect(res.json()).toEqual({ work: null });
    expect(full.queue.get(jobId)?.status).toBe('queued');
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('hand a job its worker still holds back without spending an attempt', async () => {
    const jobId = enqueueFor('studio', '01JRUN0000000000000000000T');
    const first = await asRunner(studio, RUNNER_CLAIM_PATH, { workerId: 'mini-1' });
    expect(first.json<RunnerClaimResponse>().work?.job.jobId).toBe(jobId);
    const again = await asRunner(studio, RUNNER_CLAIM_PATH, { workerId: 'mini-1' });
    expect(again.json<RunnerClaimResponse>().work?.job.jobId).toBe(jobId);
    expect(full.queue.get(jobId)).toMatchObject({ attempts: 1, claimedBy: 'mini-1' });
    // Another worker of the same host does not get it.
    const other = await asRunner(studio, RUNNER_CLAIM_PATH, { workerId: 'mini-2' });
    expect(other.json()).toEqual({ work: null });
  });

  it('refuse capabilities with a field outside the whitelist', async () => {
    const ok = await asRunner(studio, RUNNER_CAPABILITIES_PATH, {
      capabilities: [capability('studio')],
    });
    expect(ok.statusCode).toBe(200);
    const smuggled = await asRunner(studio, RUNNER_CAPABILITIES_PATH, {
      capabilities: [{ ...capability('studio'), email: 'someone@example.test' }],
    });
    expect(smuggled.statusCode).toBe(400);
    // A capability that names another host is stored under the token's host.
    await asRunner(studio, RUNNER_CAPABILITIES_PATH, { capabilities: [capability('notebook')] });
    const hosts = full.db
      .prepare<[], { host_id: string }>('SELECT DISTINCT host_id FROM target ORDER BY host_id')
      .all();
    expect(hosts).toEqual([{ host_id: 'studio' }]);
  });

  it('refuse output from a runner that does not hold the job, or for another run', async () => {
    const { runId, jobId } = queuedRun(full.db, full.queue, 'notebook');
    await asRunner(notebook, RUNNER_CLAIM_PATH, { workerId: 'laptop-1' });
    const url = runnerJobPath(jobId, 'output');

    const late = await asRunner(notebook, url, upload('laptop-2', runId));
    expect(late.statusCode).toBe(409);
    const otherRun = await asRunner(
      notebook,
      url,
      upload('laptop-1', '01JRUN0000000000000000000X'),
    );
    expect(otherRun.statusCode).toBe(400);
    const otherHost = await asRunner(notebook, url, upload('laptop-1', runId, 'studio'));
    expect(otherHost.statusCode).toBe(400);
    expect(full.db.prepare('SELECT count(*) AS n FROM output WHERE run_id = ?').get(runId)).toEqual(
      { n: 0 },
    );

    const stored = await asRunner(notebook, url, upload('laptop-1', runId));
    expect(stored.statusCode).toBe(200);
    expect(full.db.prepare('SELECT count(*) AS n FROM output WHERE run_id = ?').get(runId)).toEqual(
      { n: 1 },
    );
  });

  it('take a host config of names and hashes with the metrics, and refuse anything more', async () => {
    const { jobId } = queuedRun(full.db, full.queue, 'notebook');
    await asRunner(notebook, RUNNER_CLAIM_PATH, { workerId: 'laptop-1' });
    const url = runnerJobPath(jobId, 'metrics');
    const entry = {
      kind: 'instructions',
      name: '~/.claude/CLAUDE.md',
      sha256: 'b'.repeat(64),
      files: 1,
    };
    const hostConfig = {
      scheme: 'claudeAgent@1',
      sha256: 'c'.repeat(64),
      entries: [entry],
      truncated: false,
    };
    const ok = await asRunner(notebook, url, { ...bodyFor('metrics', ''), hostConfig });
    expect(ok.statusCode).toBe(200);
    // An older runner sends no host config at all.
    expect((await asRunner(notebook, url, bodyFor('metrics', ''))).statusCode).toBe(200);
    const withContent = await asRunner(notebook, url, {
      ...bodyFor('metrics', ''),
      hostConfig: { ...hostConfig, entries: [{ ...entry, content: 'Use shots.' }] },
    });
    expect(withContent.statusCode).toBe(400);
    const withPath = await asRunner(notebook, url, {
      ...bodyFor('metrics', ''),
      hostConfig: { ...hostConfig, home: '/home/someone' },
    });
    expect(withPath.statusCode).toBe(400);
  });

  it('store the options T3 recorded for a turn, and read a runner without them as unknown', async () => {
    const stateDb = {
      status: 'completed',
      requestedAt: new Date().toISOString(),
      startedAt: null,
      completedAt: null,
      tokens: null,
      toolCounts: { total: 0, failed: 0, byKind: {}, byTool: {} },
      webUsed: false,
      subagentsUsed: false,
      reportedModel: 'gemini-4-neon-high',
    };
    const metrics = (reported: object) => ({
      ...bodyFor('metrics', ''),
      stateDb: { ...stateDb, ...reported },
    });
    const reportedOf = (runId: string) =>
      full.db
        .prepare('SELECT reported_options_json AS o FROM turn WHERE run_id = ? AND ordinal = 0')
        .get(runId);

    const { runId, jobId } = queuedRun(full.db, full.queue, 'notebook');
    await asRunner(notebook, RUNNER_CLAIM_PATH, { workerId: 'laptop-1' });
    await asRunner(notebook, runnerJobPath(jobId, 'output'), upload('laptop-1', runId));
    const url = runnerJobPath(jobId, 'metrics');
    const old = await asRunner(notebook, url, metrics({}));
    expect(old.statusCode).toBe(200);
    expect(reportedOf(runId)).toEqual({ o: null });

    const res = await asRunner(
      notebook,
      url,
      metrics({ reportedOptions: { thought_level: 'high' } }),
    );
    expect(res.statusCode).toBe(200);
    expect(reportedOf(runId)).toEqual({ o: '{"thought_level":"high"}' });

    const tooMany = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`o${i}`, 'x']));
    const refused = await asRunner(notebook, url, metrics({ reportedOptions: tooMany }));
    expect(refused.statusCode).toBe(400);
  });

  it('list and settle archive-pending runs of the token’s host only', async () => {
    const { runId, jobId } = queuedRun(full.db, full.queue, 'notebook');
    await asRunner(notebook, RUNNER_CLAIM_PATH, { workerId: 'w' });
    full.queue.complete(jobId, 'w');
    full.db
      .prepare(
        `UPDATE run SET status = 'done', t3_thread_id = 'thread-1', t3_archive = 'pending' WHERE id = ?`,
      )
      .run(runId);

    expect((await getAsRunner(studio, RUNNER_ARCHIVE_PENDING_PATH)).json()).toEqual({
      pending: [],
    });
    expect((await getAsRunner(notebook, RUNNER_ARCHIVE_PENDING_PATH)).json()).toEqual({
      pending: [{ runId, threadId: 'thread-1' }],
    });

    const archiveOf = () =>
      full.db.prepare('SELECT t3_archive AS a FROM run WHERE id = ?').get(runId) as { a: string };
    await asRunner(studio, runnerArchivePendingPath(runId), { state: 'archived', detail: null });
    expect(archiveOf().a).toBe('pending');
    await asRunner(notebook, runnerArchivePendingPath(runId), { state: 'archived', detail: null });
    expect(archiveOf().a).toBe('archived');
  });

  it('store a late answer only for an abandoned run of the token’s host', async () => {
    const { runId, jobId } = queuedRun(full.db, full.queue, 'notebook');
    await asRunner(notebook, RUNNER_CLAIM_PATH, { workerId: 'laptop-1' });
    await asRunner(notebook, runnerJobPath(jobId, 'thread'), {
      workerId: 'laptop-1',
      threadId: 'thread-1',
      threadLink: null,
    });
    await asRunner(notebook, runnerJobPath(jobId, 'fail'), { workerId: 'laptop-1', error: 'x' });
    const { handle, collected } = upload('laptop-1', runId);
    await asRunner(notebook, runnerJobPath(jobId, 'failure'), {
      handle,
      status: 'abandoned',
      error: 'abandoned: no answer within 30 min',
    });
    const runOf = () =>
      full.db
        .prepare<[string], { status: string }>('SELECT status FROM run WHERE id = ?')
        .get(runId)!.status;
    expect(runOf()).toBe('abandoned');
    const late = { handle, collected, metrics: null };

    // Another host's token gets the same answer as for a run that does not exist.
    const stolen = await asRunner(studio, runnerLatePath(runId), {
      ...late,
      handle: { ...handle, hostId: 'studio' },
    });
    expect(stolen.statusCode).toBe(404);
    expect(stolen.json()).toEqual({ error: LATE_NOT_THIS_HOSTS_RUN });
    const missing = await asRunner(notebook, runnerLatePath('01KNORUN0000000000000000000'), {
      ...late,
      handle: { ...handle, runId: '01KNORUN0000000000000000000' },
    });
    expect(missing.json()).toEqual({ error: LATE_NOT_THIS_HOSTS_RUN });
    // The path and the handle must name the same run.
    const mixed = await asRunner(notebook, runnerLatePath('01KNORUN0000000000000000000'), late);
    expect(mixed.statusCode).toBe(400);
    // Another thread than the one the run stored is refused for good.
    const otherThread = await asRunner(notebook, runnerLatePath(runId), {
      ...late,
      handle: { ...handle, threadId: 'thread-2' },
    });
    expect(otherThread.statusCode).toBe(409);
    expect(runOf()).toBe('abandoned');

    const stored = await asRunner(notebook, runnerLatePath(runId), late);
    expect(stored.json()).toEqual({ stored: 'delivered' });
    expect(runOf()).toBe('done');
    const turn = full.db
      .prepare<[string], { status: string; collected_late_at: string | null }>(
        'SELECT status, collected_late_at FROM turn WHERE run_id = ?',
      )
      .all(runId);
    expect(turn).toHaveLength(1);
    expect(turn[0]).toMatchObject({ status: 'done', collected_late_at: expect.any(String) });
    const again = await asRunner(notebook, runnerLatePath(runId), late);
    expect(again.json()).toEqual({ stored: 'already' });
    expect(full.db.prepare('SELECT count(*) AS n FROM output WHERE run_id = ?').get(runId)).toEqual(
      { n: 1 },
    );
  });
});
