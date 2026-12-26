import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import {
  RUNNER_ARCHIVE_PENDING_PATH,
  RUNNER_CAPABILITIES_PATH,
  RUNNER_CLAIM_PATH,
  RUNNER_HELLO_PATH,
  RUNNER_JOBS_PATH,
  RUNNER_LATE_PATH,
  RUNNER_LIMITS_PATH,
} from '@artscii/shared/auth';
import { judgeReplyUploadSchema } from '@artscii/shared/judges';
import {
  archiveReportSchema,
  capabilitiesReportSchema,
  failBodySchema,
  LATE_NOT_THIS_HOSTS_RUN,
  lateOutputUploadSchema,
  leaseBodySchema,
  limitsReportSchema,
  outputUploadSchema,
  releaseBodySchema,
  runnerClaimSchema,
  runnerHelloSchema,
  threadReportSchema,
  turnFailureSchema,
  turnMetricsSchema,
  type RunnerClaimResponse,
  type RunnerHelloResponse,
} from '@artscii/shared/runner';
import { authOf, stillAuthorized } from '../auth/guard.ts';
import type { LauncherDirectory } from '../batches/directory.ts';
import type { Db } from '../db/database.ts';
import type { JobQueue } from '../jobs/queue.ts';
import { createRemoteHosts } from './remote-hosts.ts';
import {
  NOT_THIS_HOSTS_JOB,
  RUNNER_JOB_KINDS,
  RunnerApiError,
  createRunnerService,
  type HostRunnerServer,
} from './service.ts';

// The standalone runner's API (ADR 0012 for the tokens, ADR 0013 for the rest). Every route is `auth: 'runner'`:
// the guard has checked the bearer token, and the host comes from that token only. A job of another host answers
// 404, the same as a job that does not exist, so a stolen token cannot learn which jobs other hosts hold. Each
// route is a thin layer over the runner service, which the in-process runner calls directly.

export { NOT_THIS_HOSTS_JOB };

export interface RunnerRoutesOptions {
  db: Db;
  queue: JobQueue;
  dataDir: string;
  maxOutputBytes: number;
  directory: LauncherDirectory;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Signs judge input URLs (ADR 0019); the server passes the key the in-process runner uses too. */
  judgeInputKey?: Buffer;
}

function parse<T>(schema: z.ZodType<T>, body: unknown, reply: FastifyReply): T | undefined {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  void reply.code(400).send({
    error: `Bad request: ${issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : 'invalid body'}.`,
  });
  return undefined;
}

/** The host the request's runner token stands for. The guard ran first, so it is always there. */
export function runnerHost(request: FastifyRequest): string {
  const auth = authOf(request);
  if (auth.kind !== 'runner') throw new Error('runner route without a runner token');
  return auth.hostId;
}

/** Whether a job is a run, follow-up or judge job of the token's host; every job route checks this first. */
export function isJobOfHost(db: Db, jobId: string, hostId: string): boolean {
  const row = db
    .prepare<[string, string], { host: string | null }>(
      `SELECT json_extract(payload_json, '$.hostId') AS host FROM job
       WHERE id = ? AND kind IN (SELECT value FROM json_each(?))`,
    )
    .get(jobId, JSON.stringify(RUNNER_JOB_KINDS));
  return row?.host === hostId;
}

type LeaseAnswer = { ok: true; leaseExpiresAt?: string } | { ok: false; reason: string };

/** A refused lease call is a 409 with the queue's reason, which the runner reads as "stop working on it". */
function leaseReply(reply: FastifyReply, result: LeaseAnswer) {
  if (!result.ok) return reply.code(409).send({ error: result.reason });
  return result.leaseExpiresAt ? { leaseExpiresAt: result.leaseExpiresAt } : { ok: true };
}

/** JSON escapes an HTML file to at most 6 bytes per byte (`\u0000`); the size cap itself applies after parsing. */
export function outputBodyLimit(maxOutputBytes: number): number {
  return maxOutputBytes * 6 + 1024 * 1024;
}

export function runnerRoutes(app: FastifyInstance, options: RunnerRoutesOptions): void {
  const { db, queue } = options;
  const now = options.now ?? (() => new Date());
  const remote = createRemoteHosts({ db, directory: options.directory, now });
  const service = createRunnerService({
    db,
    queue,
    dataDir: options.dataDir,
    maxOutputBytes: options.maxOutputBytes,
    now,
    ...(options.sleep ? { sleep: options.sleep } : {}),
    ...(options.judgeInputKey ? { judgeInputKey: options.judgeInputKey } : {}),
    onHealth: (hostId, health) => remote.noteHealth(hostId, health),
    onCapabilities: (hostId, caps) => remote.noteCapabilities(hostId, caps),
    onContact: (hostId) => remote.noteContact(hostId),
  });
  // The server's own launchers (in-process T3 runner, fake hosts) are registered before the routes, so they keep
  // their hosts; every other host with a live runner token shows in the dialog, offline until its runner reports.
  remote.registerKnown();
  const runner = { config: { auth: 'runner' as const } };
  const serverOf = (req: FastifyRequest): HostRunnerServer => service.forHost(runnerHost(req));

  // A long poll must end when the server shuts down, not hold `close()` for its whole wait.
  let closing = false;
  app.addHook('preClose', async () => {
    closing = true;
  });

  /** Runs a service call and turns its refusals into answers; anything else is a 500 as usual. */
  async function answer<T>(
    reply: FastifyReply,
    call: () => T | Promise<T>,
  ): Promise<T | FastifyReply> {
    try {
      return await call();
    } catch (err) {
      if (err instanceof RunnerApiError) return reply.code(err.status).send({ error: err.message });
      throw err;
    }
  }

  app.post(RUNNER_HELLO_PATH, runner, async (req, reply): Promise<RunnerHelloResponse | void> => {
    const body = parse(runnerHelloSchema, req.body, reply);
    if (!body) return;
    const hostId = runnerHost(req);
    return service.forHost(hostId).reportHealth({
      hostId,
      ok: body.healthy,
      t3Version: body.t3Version,
      checkedAt: now().toISOString(),
      problem: body.healthy
        ? null
        : (body.problem ?? 'The runner reports that T3 does not answer.'),
    });
  });

  // Which host the token stands for, and nothing else: the runner asks once at start, before it reports any health,
  // so a token for another host never gets this machine's T3 reported under that host's name.
  app.get(RUNNER_HELLO_PATH, runner, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    return { hostId: runnerHost(req) };
  });

  app.post(RUNNER_CAPABILITIES_PATH, runner, async (req, reply) => {
    const body = parse(capabilitiesReportSchema, req.body, reply);
    if (!body) return;
    return serverOf(req).reportCapabilities(body.capabilities);
  });

  app.post(RUNNER_LIMITS_PATH, runner, async (req, reply) => {
    const body = parse(limitsReportSchema, req.body, reply);
    if (!body) return;
    serverOf(req).reportLimits(body.limits);
    return { ok: true };
  });

  app.post(RUNNER_CLAIM_PATH, runner, async (req, reply): Promise<RunnerClaimResponse | void> => {
    const body = parse(runnerClaimSchema, req.body, reply);
    if (!body) return;
    reply.header('cache-control', 'no-store');
    let gone = false;
    reply.raw.once('close', () => {
      gone = true;
    });
    const work = await serverOf(req).claimWaiting(
      body.workerId,
      body.waitMs ?? 0,
      () => gone || closing || !stillAuthorized(req),
    );
    return { work };
  });

  app.get(RUNNER_ARCHIVE_PENDING_PATH, runner, async (req) => ({
    pending: serverOf(req).archivePending(),
  }));

  app.post<{ Params: { runId: string } }>(
    `${RUNNER_ARCHIVE_PENDING_PATH}/:runId`,
    runner,
    async (req, reply) => {
      const body = parse(archiveReportSchema, req.body, reply);
      if (!body) return;
      serverOf(req).settleArchive(req.params.runId, body.state, body.detail);
      return { ok: true };
    },
  );

  // The late watch's delivery. No job any more; the service checks that the run is the token host's. The run id
  // in the path must be the handle's, so a log line of the path never names another run than the one stored.
  app.post<{ Params: { runId: string } }>(
    `${RUNNER_LATE_PATH}/:runId`,
    { ...runner, bodyLimit: outputBodyLimit(options.maxOutputBytes) },
    async (req, reply) => {
      const body = parse(lateOutputUploadSchema, req.body, reply);
      if (!body) return;
      if (body.handle.runId !== req.params.runId) {
        return reply.code(400).send({ error: 'The handle names another run than the path.' });
      }
      // The schema's optional metric fields become unknown, as on the job metrics route.
      const metrics = body.metrics && {
        ...body.metrics,
        hostConfig: body.metrics.hostConfig ?? null,
        stateDb: body.metrics.stateDb && {
          ...body.metrics.stateDb,
          reportedOptions: body.metrics.stateDb.reportedOptions ?? null,
        },
        stateDbProblemIsNew: false,
      };
      return answer(reply, async (): Promise<unknown> => {
        const stored = await serverOf(req).deliverLate(body.handle, body.collected, metrics);
        if ('refused' in stored) {
          return reply
            .code(stored.refused === LATE_NOT_THIS_HOSTS_RUN ? 404 : 409)
            .send({ error: stored.refused });
        }
        return stored;
      });
    },
  );

  // --- One job's routes. The host check comes before the body is even parsed. ---

  type JobReq = FastifyRequest<{ Params: { jobId: string } }>;
  const jobRoute = {
    config: { auth: 'runner' as const },
    preHandler: async (req: FastifyRequest, reply: FastifyReply) => {
      const { jobId } = (req as JobReq).params;
      if (!isJobOfHost(db, jobId, runnerHost(req))) {
        return reply.code(404).send({ error: NOT_THIS_HOSTS_JOB });
      }
    },
  };
  const jobPath = (action: string) => `${RUNNER_JOBS_PATH}/:jobId/${action}`;
  const kindOf = (jobId: string) =>
    db.prepare<[string], { kind: string }>('SELECT kind FROM job WHERE id = ?').get(jobId)?.kind;

  app.post<{ Params: { jobId: string } }>(jobPath('heartbeat'), jobRoute, async (req, reply) => {
    const body = parse(leaseBodySchema, req.body, reply);
    if (!body) return;
    return answer(reply, async () =>
      leaseReply(reply, await serverOf(req).heartbeat(req.params.jobId, body.workerId)),
    );
  });

  app.post<{ Params: { jobId: string } }>(jobPath('thread'), jobRoute, async (req, reply) => {
    const body = parse(threadReportSchema, req.body, reply);
    if (!body) return;
    return answer(reply, async () =>
      leaseReply(
        reply,
        await serverOf(req).reportThread(req.params.jobId, body.workerId, {
          threadId: body.threadId,
          threadLink: body.threadLink,
        }),
      ),
    );
  });

  app.post<{ Params: { jobId: string } }>(jobPath('complete'), jobRoute, async (req, reply) => {
    const body = parse(leaseBodySchema, req.body, reply);
    if (!body) return;
    return answer(reply, async () =>
      leaseReply(reply, await serverOf(req).complete(req.params.jobId, body.workerId)),
    );
  });

  app.post<{ Params: { jobId: string } }>(jobPath('fail'), jobRoute, async (req, reply) => {
    const body = parse(failBodySchema, req.body, reply);
    if (!body) return;
    return answer(reply, async () =>
      leaseReply(reply, await serverOf(req).fail(req.params.jobId, body.workerId, body.error)),
    );
  });

  app.post<{ Params: { jobId: string } }>(jobPath('release'), jobRoute, async (req, reply) => {
    const body = parse(releaseBodySchema, req.body, reply);
    if (!body) return;
    return answer(reply, async () =>
      leaseReply(reply, await serverOf(req).release(req.params.jobId, body.workerId, body.reason)),
    );
  });

  app.get<{ Params: { jobId: string } }>(jobPath('state'), jobRoute, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    return answer(reply, () => serverOf(req).jobState(req.params.jobId));
  });

  app.post<{ Params: { jobId: string } }>(
    jobPath('output'),
    { ...jobRoute, bodyLimit: outputBodyLimit(options.maxOutputBytes) },
    async (req, reply) => {
      const body = parse(outputUploadSchema, req.body, reply);
      if (!body) return;
      const { jobId } = req.params;
      return answer(reply, async () => {
        const server = serverOf(req);
        if (kindOf(jobId) === 'followup') {
          await server.deliverFollowUp(jobId, body.workerId, body.handle, body.collected);
          return { stored: 'delivered' as const };
        }
        return {
          stored: await server.deliverRun(jobId, body.workerId, body.handle, body.collected),
        };
      });
    },
  );

  app.post<{ Params: { jobId: string } }>(jobPath('failure'), jobRoute, async (req, reply) => {
    const body = parse(turnFailureSchema, req.body, reply);
    if (!body) return;
    const { jobId } = req.params;
    return answer(reply, async () => {
      const server = serverOf(req);
      const kind = kindOf(jobId);
      if (kind === 'judge') {
        await server.recordJudgeFailure(jobId, body.handle, body.status, body.error);
        return { stored: true };
      }
      if (kind === 'followup') {
        if (!body.handle) return { stored: false };
        return server.recordFollowUpFailure(jobId, body.handle, body.status, body.error);
      }
      await server.recordRunFailure(jobId, body.handle, body.status, body.error);
      return { stored: true };
    });
  });

  // A judge job's staged inputs (ADR 0019). The host check ran in the preHandler; the signature must cover
  // this job and this name, and the name must be one the job lists. Bytes, not JSON: stills are PNGs.
  app.get<{ Params: { jobId: string; name: string }; Querystring: { exp?: string; sig?: string } }>(
    `${RUNNER_JOBS_PATH}/:jobId/inputs/:name`,
    jobRoute,
    async (req, reply) => {
      reply.header('cache-control', 'no-store');
      return answer(reply, () => {
        const read = serverOf(req).judgeInput(
          req.params.jobId,
          req.params.name,
          req.query.exp,
          req.query.sig,
        );
        if (!read.ok) return reply.code(read.status).send({ error: read.error });
        return reply.type(read.contentType).send(read.bytes);
      });
    },
  );

  app.post<{ Params: { jobId: string } }>(jobPath('judge-answer'), jobRoute, async (req, reply) => {
    const body = parse(judgeReplyUploadSchema, req.body, reply);
    if (!body) return;
    return answer(reply, async () =>
      serverOf(req).deliverJudge(
        req.params.jobId,
        body.workerId,
        body.handle,
        body.reply,
        body.reportedModel,
      ),
    );
  });

  app.post<{ Params: { jobId: string } }>(jobPath('metrics'), jobRoute, async (req, reply) => {
    const body = parse(turnMetricsSchema, req.body, reply);
    if (!body) return;
    // An older runner sends no reportedOptions: unknown, like a turn without a state DB read.
    const stateDb = body.stateDb && {
      ...body.stateDb,
      reportedOptions: body.stateDb.reportedOptions ?? null,
    };
    return answer(reply, () =>
      serverOf(req).recordMetrics(req.params.jobId, {
        ...body,
        hostConfig: body.hostConfig ?? null,
        stateDb,
        stateDbProblemIsNew: false,
      }),
    );
  });

  app.post<{ Params: { jobId: string } }>(jobPath('archive'), jobRoute, async (req, reply) => {
    const body = parse(archiveReportSchema, req.body, reply);
    if (!body) return;
    return answer(reply, () => {
      serverOf(req).setArchive(req.params.jobId, body.state, body.detail);
      return { ok: true };
    });
  });
}
