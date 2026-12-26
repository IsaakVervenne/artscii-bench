import { createReadStream } from 'node:fs';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { z } from 'zod';
import {
  EXPORT_CLAIM_PATH,
  EXPORT_JOBS_PATH,
  EXPORTS_PATH,
  MAX_CLIP_BYTES,
  clipUploadSchema,
  exportClaimRequestSchema,
  exportClipRequestSchema,
  exportCompleteRequestSchema,
  exportFailRequestSchema,
  exportHeartbeatRequestSchema,
  exportRequestSchema,
  type ExportClaimResponse,
  type ExportClipResponse,
  type ExportView,
} from '@artscii/shared/exports';
import { isOutputId } from '@artscii/shared/render';
import { OUTPUTS_PATH } from '@artscii/shared/runs';
import type { ExportStore } from './store.ts';

export interface ExportRoutesOptions {
  store: ExportStore;
  log?: { info(obj: object, msg: string): void };
}

/** One clip per request, base64 in JSON, plus room for the other fields. */
const CLIP_BODY_LIMIT = Math.ceil((MAX_CLIP_BYTES * 4) / 3) + 64 * 1024;

const NO_OUTPUT = 'No output with this id. Open it from the run list.';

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
 * The export page's API (UI session) and the export job API of the capture worker (capture token, ADR 0012).
 * Every state change is a POST, which the state-change guard holds to its header; the download is a plain GET
 * that reads a file the database names.
 */
export function exportRoutes(app: FastifyInstance, options: ExportRoutesOptions): void {
  const { store } = options;

  app.get<{ Params: { outputId: string } }>(
    `${OUTPUTS_PATH}/:outputId/export`,
    async (req, reply): Promise<ExportView | void> => {
      const view = isOutputId(req.params.outputId) ? store.view(req.params.outputId) : null;
      if (!view) return reply.code(404).send({ error: NO_OUTPUT });
      reply.header('cache-control', 'no-store');
      return view;
    },
  );

  app.post<{ Params: { outputId: string } }>(
    `${OUTPUTS_PATH}/:outputId/export-jobs`,
    async (req, reply) => {
      if (!isOutputId(req.params.outputId)) return reply.code(404).send({ error: NO_OUTPUT });
      const body = parse(exportRequestSchema, req.body, reply);
      if (!body) return;
      const result = store.request(req.params.outputId, body);
      if (!result.ok) return reply.code(result.status).send({ error: result.error });
      return reply.code(201).send({ jobId: result.jobId });
    },
  );

  app.post(EXPORTS_PATH, async (req, reply): Promise<ExportClipResponse | void> => {
    const body = parse(exportClipRequestSchema, req.body, reply);
    if (!body) return;
    const result = store.exportClip(body.captureId);
    if (!result.ok) return reply.code(result.status).send({ error: result.error });
    return { name: result.name, created: result.created };
  });

  app.get<{ Params: { captureId: string } }>(
    '/api/clips/:captureId/download',
    async (req, reply) => {
      const file = store.clipFile(req.params.captureId);
      if (!file) return reply.code(404).send({ error: 'No such clip. Reload the export page.' });
      return reply
        .header('content-type', file.contentType)
        .header('content-length', String(file.bytes))
        .header('content-disposition', `attachment; filename="${file.name}"`)
        .header('x-content-type-options', 'nosniff')
        .header('cache-control', 'private, no-cache')
        .send(createReadStream(file.path));
    },
  );

  // ---- The capture worker ----
  const worker = { config: { auth: 'capture' as const } };

  app.post(EXPORT_CLAIM_PATH, worker, async (req, reply): Promise<ExportClaimResponse | void> => {
    const body = parse(exportClaimRequestSchema, req.body, reply);
    if (!body) return;
    reply.header('cache-control', 'no-store');
    return { job: await store.claim(body.workerId) };
  });

  app.post<{ Params: { jobId: string } }>(
    `${EXPORT_JOBS_PATH}/:jobId/heartbeat`,
    worker,
    async (req, reply) => {
      const body = parse(exportHeartbeatRequestSchema, req.body, reply);
      if (!body) return;
      const result = store.heartbeat(req.params.jobId, body.workerId);
      if (!result.ok) return reply.code(409).send({ error: result.reason });
      return { leaseExpiresAt: result.leaseExpiresAt };
    },
  );

  app.post<{ Params: { jobId: string } }>(
    `${EXPORT_JOBS_PATH}/:jobId/clips`,
    { ...worker, bodyLimit: CLIP_BODY_LIMIT },
    async (req, reply) => {
      const body = parse(clipUploadSchema, req.body, reply);
      if (!body) return;
      const result = store.uploadClip(req.params.jobId, body);
      if (!result.ok) return reply.code(result.status).send({ error: result.error });
      return { ok: true };
    },
  );

  app.post<{ Params: { jobId: string } }>(
    `${EXPORT_JOBS_PATH}/:jobId/complete`,
    worker,
    async (req, reply) => {
      const body = parse(exportCompleteRequestSchema, req.body, reply);
      if (!body) return;
      const result = store.complete(req.params.jobId, body.workerId);
      if (!result.ok) return reply.code(result.status).send({ error: result.error });
      options.log?.info({ jobId: req.params.jobId, clips: result.clips }, 'export stored');
      return { ok: true };
    },
  );

  app.post<{ Params: { jobId: string } }>(
    `${EXPORT_JOBS_PATH}/:jobId/fail`,
    worker,
    async (req, reply) => {
      const body = parse(exportFailRequestSchema, req.body, reply);
      if (!body) return;
      const result = store.fail(req.params.jobId, body.workerId, body.error, body.retry);
      if (!result.ok) return reply.code(409).send({ error: result.reason });
      return { ok: true };
    },
  );
}
