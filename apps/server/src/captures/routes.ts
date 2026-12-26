import type { FastifyInstance, FastifyReply } from 'fastify';
import type { z } from 'zod';
import {
  CAPTURE_CLAIM_PATH,
  CAPTURE_JOBS_PATH,
  MAX_CAPTURE_FILE_BYTES,
  captureClaimRequestSchema,
  captureCompleteRequestSchema,
  captureFailRequestSchema,
  captureHeartbeatRequestSchema,
  type CaptureClaimResponse,
  type CaptureInfo,
} from '@artscii/shared/captures';
import { isOutputId } from '@artscii/shared/render';
import { OUTPUTS_PATH } from '@artscii/shared/runs';
import type { CaptureStore } from './store.ts';

export interface CaptureRoutesOptions {
  store: CaptureStore;
  log?: { info(obj: object, msg: string): void };
}

/**
 * Fastify's default of 1 MiB fits no still. Base64 in JSON is a third larger than the PNGs; this fits six files
 * at the per-file maximum, and a real 1280x720 still is well under 1 MiB.
 */
const COMPLETE_BODY_LIMIT = Math.ceil((MAX_CAPTURE_FILE_BYTES * 6 * 4) / 3);

function parse<T>(schema: z.ZodType<T>, body: unknown, reply: FastifyReply): T | undefined {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  void reply.code(400).send({
    error: `Bad request: ${issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : 'invalid body'}.`,
  });
  return undefined;
}

/**
 * The capture worker's API (ADR 0011). Every call is a POST, so the state-change guard asks for the custom
 * header; claim mints a signed render URL, which is no more than `GET /api/render-url/:id` hands the UI.
 */
export function captureRoutes(app: FastifyInstance, options: CaptureRoutesOptions): void {
  const { store } = options;
  // The worker's routes take a capture token when sign-in is on (ADR 0012); the UI's session does not open them.
  const worker = { config: { auth: 'capture' as const } };

  app.post(CAPTURE_CLAIM_PATH, worker, async (req, reply): Promise<CaptureClaimResponse | void> => {
    const body = parse(captureClaimRequestSchema, req.body, reply);
    if (!body) return;
    reply.header('cache-control', 'no-store');
    return { job: await store.claim(body.workerId) };
  });

  app.post<{ Params: { jobId: string } }>(
    `${CAPTURE_JOBS_PATH}/:jobId/heartbeat`,
    worker,
    async (req, reply) => {
      const body = parse(captureHeartbeatRequestSchema, req.body, reply);
      if (!body) return;
      const result = store.heartbeat(req.params.jobId, body.workerId);
      if (!result.ok) return reply.code(409).send({ error: result.reason });
      return { leaseExpiresAt: result.leaseExpiresAt };
    },
  );

  app.post<{ Params: { jobId: string } }>(
    `${CAPTURE_JOBS_PATH}/:jobId/complete`,
    { ...worker, bodyLimit: COMPLETE_BODY_LIMIT },
    async (req, reply) => {
      const body = parse(captureCompleteRequestSchema, req.body, reply);
      if (!body) return;
      const result = store.complete(req.params.jobId, body);
      if (!result.ok) return reply.code(result.status).send({ error: result.error });
      options.log?.info(
        {
          jobId: req.params.jobId,
          files: result.captures.length,
          blockedRequests: body.blockedRequests,
        },
        'capture stored',
      );
      return { captures: result.captures };
    },
  );

  app.post<{ Params: { jobId: string } }>(
    `${CAPTURE_JOBS_PATH}/:jobId/fail`,
    worker,
    async (req, reply) => {
      const body = parse(captureFailRequestSchema, req.body, reply);
      if (!body) return;
      const result = store.fail(req.params.jobId, body.workerId, body.error, body.retry);
      if (!result.ok) return reply.code(409).send({ error: result.reason });
      return { ok: true };
    },
  );

  app.get<{ Params: { outputId: string } }>(
    `${OUTPUTS_PATH}/:outputId/captures`,
    async (req, reply): Promise<{ captures: CaptureInfo[] } | void> => {
      if (!isOutputId(req.params.outputId)) {
        return reply
          .code(404)
          .send({ error: 'No output with this id. Open it from the run list.' });
      }
      return { captures: store.list(req.params.outputId) };
    },
  );
}
