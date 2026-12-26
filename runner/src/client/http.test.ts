import { describe, expect, it } from 'vitest';
import {
  RUNNER_CLAIM_PATH,
  RUNNER_HELLO_PATH,
  runnerJobPath,
  runnerLatePath,
} from '@artscii/shared/auth';
import type { RunHandle, TargetCapability } from '@artscii/shared/launcher';
import { LATE_NOT_THIS_HOSTS_RUN } from '@artscii/shared/runner';
import { STATE_CHANGE_HEADERS } from '@artscii/shared/security';
import { RunnerHttpError, createHttpRunnerServer } from './http.ts';

const TOKEN = `artscii_01JT0KEN0000000000000000AB_${'x'.repeat(43)}`;

interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

/** A fetch that answers from a list, one answer per call, and records what it was asked. */
function fakeFetch(answers: Array<{ status: number; body?: unknown } | Error>) {
  const seen: Seen[] = [];
  const fetch = (async (input: URL | string, init?: RequestInit) => {
    seen.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: { ...(init?.headers as Record<string, string>) },
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    const next = answers.shift();
    if (!next) throw new Error('no more answers');
    if (next instanceof Error) throw next;
    return new Response(next.body === undefined ? '' : JSON.stringify(next.body), {
      status: next.status,
    });
  }) as typeof globalThis.fetch;
  return { fetch, seen };
}

function server(answers: Parameters<typeof fakeFetch>[0]) {
  const f = fakeFetch(answers);
  const slept: number[] = [];
  const s = createHttpRunnerServer({
    serverUrl: 'https://artscii.tail.test',
    token: TOKEN,
    fetch: f.fetch,
    sleep: async (ms) => {
      slept.push(ms);
    },
  });
  return { s, seen: f.seen, slept };
}

describe('createHttpRunnerServer', () => {
  it('sends the token only in the Authorization header, and the state-change header on a POST', async () => {
    const { s, seen } = server([
      { status: 200, body: { hostId: 'notebook' } },
      { status: 200, body: { work: null } },
    ]);
    expect(await s.whoami()).toEqual({ hostId: 'notebook' });
    expect(await s.claim('w-1', 25_000)).toBeNull();

    expect(seen[0]).toMatchObject({
      method: 'GET',
      url: `https://artscii.tail.test${RUNNER_HELLO_PATH}`,
    });
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(seen[0]!.headers).not.toHaveProperty('x-artscii-request');
    expect(seen[1]).toMatchObject({
      method: 'POST',
      url: `https://artscii.tail.test${RUNNER_CLAIM_PATH}`,
      body: { workerId: 'w-1', waitMs: 25_000 },
    });
    expect(seen[1]!.headers).toMatchObject(STATE_CHANGE_HEADERS);
    for (const call of seen) expect(call.url).not.toContain(TOKEN.slice(-43));
  });

  it('sends the host config field by field, so nothing else can ride along', async () => {
    const { s, seen } = server([{ status: 200, body: { stored: true, subagentsWhileOff: false } }]);
    const entry = {
      kind: 'skill' as const,
      name: '~/.claude/skills/shots/',
      sha256: 'b'.repeat(64),
      files: 2,
    };
    await s.recordMetrics('01JOB', {
      wallMs: 1,
      settledAt: null,
      limitBefore: null,
      limitAfter: null,
      stateDb: null,
      stateDbProblem: null,
      stateDbProblemIsNew: true,
      hostConfig: {
        scheme: 'claudeAgent@1',
        sha256: 'c'.repeat(64),
        // Fields a bug could add; the copy drops them.
        entries: [{ ...entry, content: 'Use shots.' } as typeof entry],
        truncated: false,
        ...({ home: '/home/someone' } as object),
      },
    });
    expect(seen[0]!.url).toBe(`https://artscii.tail.test${runnerJobPath('01JOB', 'metrics')}`);
    expect(seen[0]!.body).toMatchObject({
      hostConfig: {
        scheme: 'claudeAgent@1',
        sha256: 'c'.repeat(64),
        entries: [entry],
        truncated: false,
      },
    });
    expect(JSON.stringify(seen[0]!.body)).not.toMatch(/content|home|stateDbProblemIsNew/);
  });

  it('tries again after a 503 or a network error, with the delays it was given', async () => {
    const { s, seen, slept } = server([
      { status: 503, body: { error: 'restarting' } },
      new TypeError('fetch failed'),
      { status: 200, body: { leaseExpiresAt: '2026-12-01T00:02:00.000Z' } },
    ]);
    expect(await s.heartbeat('01JOB', 'w-1')).toEqual({
      ok: true,
      leaseExpiresAt: '2026-12-01T00:02:00.000Z',
    });
    expect(seen).toHaveLength(3);
    expect(slept).toEqual([1_000, 3_000]);
  });

  it('gives up after the last retry with a message that names the call, not the token', async () => {
    const err = new TypeError('fetch failed');
    const { s, slept } = server([err, err, err, err]);
    const call = s.archivePending();
    await expect(call).rejects.toThrow(
      'The server at https://artscii.tail.test did not answer GET /api/runner/archive-pending: fetch failed.',
    );
    expect(slept).toEqual([1_000, 3_000, 9_000]);
  });

  it('reads a 409 or 404 on a lease call as "this runner does not hold the job"', async () => {
    const { s } = server([
      { status: 409, body: { error: 'Job 01JOB is claimed by another worker.' } },
      { status: 404, body: { error: 'No job with this id for this runner host.' } },
    ]);
    expect(await s.complete('01JOB', 'w-1')).toEqual({
      ok: false,
      reason: 'Job 01JOB is claimed by another worker.',
    });
    expect(await s.heartbeat('01JOB', 'w-1')).toEqual({
      ok: false,
      reason: 'No job with this id for this runner host.',
    });
  });

  it('stops on a 401 with what to do, without retrying', async () => {
    const { s, seen } = server([{ status: 401, body: { error: 'Sign in first.' } }]);
    const call = s.claim('w-1', 0);
    await expect(call).rejects.toBeInstanceOf(RunnerHttpError);
    await expect(call).rejects.toThrow(/refused the runner token\. Make a new runner token/);
    expect(seen).toHaveLength(1);
  });

  it('passes on the server’s message for any other refusal', async () => {
    const { s } = server([{ status: 400, body: { error: 'Bad request: body: too big.' } }]);
    await expect(s.setArchive('01JOB', 'archived', null)).rejects.toMatchObject({
      status: 400,
      message: 'Bad request: body: too big.',
    });
  });

  it('copies only the whitelisted fields of a capability', async () => {
    const { s, seen } = server([{ status: 200, body: { accounts: 1, targets: 1 } }]);
    const cap = {
      hostId: 'notebook',
      providerInstanceId: 'claudeAgent',
      harness: 'claudeAgent',
      authKind: 'subscription',
      accountKey: 'a'.repeat(64),
      label: 'Claude',
      models: [{ slug: 'claude-opus-5-5', family: 'claude', isDefault: true, email: 'x' }],
      refusedModels: [],
      options: [],
      email: 'someone@example.test',
      endpoint: 'https://example.test',
    } as unknown as TargetCapability;
    await s.reportCapabilities([cap]);
    const sent = JSON.stringify(seen[0]!.body);
    expect(sent).not.toContain('someone@example.test');
    expect(sent).not.toContain('endpoint');
    expect(sent).not.toContain('"email"');
  });

  describe('late delivery', () => {
    const handle: RunHandle = {
      hostId: 'notebook',
      runId: '01JRUN0000000000000000000A',
      threadId: 'mcp:t',
      threadLink: null,
      turn: { ordinal: 0, t3RunId: 'run:1', requestedAt: '2026-12-03T19:40:00.000Z' },
    };
    const collected = {
      ok: true as const,
      html: '<html></html>',
      extraction: 'file' as const,
      warnings: [],
      reportedModel: null,
    };

    it('posts the handle, the output and no metrics to the run’s late path', async () => {
      const { s, seen } = server([{ status: 200, body: { stored: 'delivered' } }]);
      expect(await s.deliverLate(handle, collected, null)).toEqual({ stored: 'delivered' });
      expect(seen[0]).toMatchObject({
        method: 'POST',
        url: `https://artscii.tail.test${runnerLatePath(handle.runId)}`,
        body: { handle, collected, metrics: null },
      });
    });

    it('reads a 409, or the 404 for another host’s run, as a refusal for good', async () => {
      const { s } = server([
        { status: 409, body: { error: 'Run x is done now, not abandoned; nothing was stored.' } },
        { status: 404, body: { error: LATE_NOT_THIS_HOSTS_RUN } },
      ]);
      expect(await s.deliverLate(handle, collected, null)).toEqual({
        refused: 'Run x is done now, not abandoned; nothing was stored.',
      });
      expect(await s.deliverLate(handle, collected, null)).toEqual({
        refused: LATE_NOT_THIS_HOSTS_RUN,
      });
    });

    it('throws on a 404 of a server without the route, so the watch tries again later', async () => {
      const { s } = server([
        { status: 404, body: { error: 'Route POST:/api/runner/late/x not found' } },
      ]);
      await expect(s.deliverLate(handle, collected, null)).rejects.toBeInstanceOf(RunnerHttpError);
    });
  });

  it('answers null for the state of a job the server does not know for this host', async () => {
    const { s, seen } = server([{ status: 404, body: { error: 'No job.' } }]);
    expect(await s.jobState('01JOB')).toBeNull();
    expect(seen[0]).toMatchObject({
      method: 'GET',
      url: `https://artscii.tail.test${runnerJobPath('01JOB', 'state')}`,
    });
  });

  describe('judge inputs', () => {
    const input = (url: string) => ({
      name: 'still-01s.png',
      sha256: '0'.repeat(64),
      bytes: 3,
      url,
    });
    const own = '/api/runner/jobs/01JJOB/inputs/still-01s.png?exp=1&sig=abc';

    it('fetches its own job’s input as bytes, with the token in the header only', async () => {
      const { s, seen } = server([{ status: 200, body: 'abc' }]);
      const bytes = await s.fetchJudgeInput('01JJOB', input(own));
      expect(Buffer.from(bytes).toString()).toBe('"abc"');
      expect(seen[0]!.url).toBe(`https://artscii.tail.test${own}`);
      expect(seen[0]!.url).not.toContain(TOKEN);
      expect(seen[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    });

    it.each([
      [
        'another origin',
        'https://evil.test/api/runner/jobs/01JJOB/inputs/still-01s.png?exp=1&sig=a',
      ],
      ['a protocol-relative URL', '//evil.test/api/runner/jobs/01JJOB/inputs/still-01s.png'],
      ['another job', '/api/runner/jobs/01JOTHER/inputs/still-01s.png?exp=1&sig=a'],
      ['another input', '/api/runner/jobs/01JJOB/inputs/metrics.json?exp=1&sig=a'],
    ])('never sends the token to %s', async (_name, url) => {
      const { s, seen } = server([]);
      await expect(s.fetchJudgeInput('01JJOB', input(url))).rejects.toThrow(/not one of job/);
      expect(seen).toEqual([]);
    });

    it('reports a refusal with its status, so staging can fail for good', async () => {
      const { s } = server([{ status: 403, body: { error: 'not valid for this job' } }]);
      const err = await Promise.resolve(s.fetchJudgeInput('01JJOB', input(own))).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(RunnerHttpError);
      expect((err as RunnerHttpError).status).toBe(403);
    });
  });
});
