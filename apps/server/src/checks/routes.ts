import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  CHECK_CLAIM_PATH,
  CHECK_JOBS_PATH,
  CHECKS_RERUN_STALE_PATH,
  checkCompleteRequestSchema,
  type CheckClaimResponse,
  type ChecksRerunResponse,
  type OutputChecks,
} from '@artscii/shared/checks';
import { isOutputId } from '@artscii/shared/render';
import { OUTPUTS_PATH } from '@artscii/shared/runs';
import type { CheckStore } from './store.ts';

export interface CheckRoutesOptions {
  store: CheckStore;
  log?: { info(obj: object, msg: string): void };
}

const workerIdSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,100}$/);
const claimSchema = z.strictObject({ workerId: workerIdSchema });
const failSchema = z.strictObject({
  workerId: workerIdSchema,
  error: z.string().min(1).max(2000),
  retry: z.boolean(),
});

function parse<T>(schema: z.ZodType<T>, body: unknown, reply: FastifyReply): T | undefined {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  void reply.code(400).send({
    error: `Bad request: ${issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : 'invalid body'}.`,
  });
  return undefined;
}

const NO_OUTPUT = 'No output with this id. Open it from the run list.';

/**
 * The check job API for the capture worker (capture token when sign-in is on, ADR 0012), and the results and
 * re-runs for the UI. Every write is a POST, so the state-change guard asks for the custom header.
 */
export function checkRoutes(app: FastifyInstance, options: CheckRoutesOptions): void {
  const { store } = options;
  const worker = { config: { auth: 'capture' as const } };

  app.post(CHECK_CLAIM_PATH, worker, async (req, reply): Promise<CheckClaimResponse | void> => {
    const body = parse(claimSchema, req.body, reply);
    if (!body) return;
    reply.header('cache-control', 'no-store');
    return { job: await store.claim(body.workerId) };
  });

  app.post<{ Params: { jobId: string } }>(
    `${CHECK_JOBS_PATH}/:jobId/heartbeat`,
    worker,
    async (req, reply) => {
      const body = parse(claimSchema, req.body, reply);
      if (!body) return;
      const result = store.heartbeat(req.params.jobId, body.workerId);
      if (!result.ok) return reply.code(409).send({ error: result.reason });
      return { leaseExpiresAt: result.leaseExpiresAt };
    },
  );

  app.post<{ Params: { jobId: string } }>(
    `${CHECK_JOBS_PATH}/:jobId/complete`,
    worker,
    async (req, reply) => {
      const body = parse(checkCompleteRequestSchema, req.body, reply);
      if (!body) return;
      const result = store.complete(req.params.jobId, body);
      if (!result.ok) return reply.code(result.status).send({ error: result.error });
      options.log?.info(
        { jobId: req.params.jobId, results: result.results.length, measuredOn: body.measuredOn },
        'check results stored',
      );
      return { results: result.results };
    },
  );

  app.post<{ Params: { jobId: string } }>(
    `${CHECK_JOBS_PATH}/:jobId/fail`,
    worker,
    async (req, reply) => {
      const body = parse(failSchema, req.body, reply);
      if (!body) return;
      const result = store.fail(req.params.jobId, body.workerId, body.error, body.retry);
      if (!result.ok) return reply.code(409).send({ error: result.reason });
      return { ok: true };
    },
  );

  app.get<{ Params: { outputId: string } }>(
    `${OUTPUTS_PATH}/:outputId/checks`,
    async (req, reply): Promise<OutputChecks | void> => {
      const checks = isOutputId(req.params.outputId) ? store.list(req.params.outputId) : null;
      if (!checks) return reply.code(404).send({ error: NO_OUTPUT });
      return checks;
    },
  );

  app.post<{ Params: { outputId: string } }>(
    `${OUTPUTS_PATH}/:outputId/checks/rerun`,
    async (req, reply): Promise<ChecksRerunResponse | void> => {
      const result = isOutputId(req.params.outputId) ? store.rerun(req.params.outputId) : null;
      if (!result) return reply.code(404).send({ error: NO_OUTPUT });
      return result;
    },
  );

  app.post(CHECKS_RERUN_STALE_PATH, async (): Promise<ChecksRerunResponse> => store.rerunStale());
}
