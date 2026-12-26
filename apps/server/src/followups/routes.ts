// The follow-up API. A T3 run's follow-up is queued for the runner on its host; a manual run's follow-up
// is the message the user copied plus the pasted answer, stored at once with the same linking.
import type { FastifyInstance } from 'fastify';
import {
  composeFollowUp,
  FOLLOWUP_FOOTER_VERSION,
  followUpRequestSchema,
  manualFollowUpRequestSchema,
  type FollowUpResponse,
  type RunHistory,
} from '@artscii/shared/followups';
import { isOutputId } from '@artscii/shared/render';
import {
  COLLECTION_FAILURE_MESSAGES,
  OUTPUTS_PATH,
  RUNS_PATH,
  type ApiError,
} from '@artscii/shared/runs';
import type { z } from 'zod';
import type { Db } from '../db/database.ts';
import type { JobQueue } from '../jobs/queue.ts';
import { tooLargeMessage } from '../outputs/config.ts';
import { collectManualAnswer } from '../runs/collect.ts';
import { createFollowUpStore, FollowUpError } from './store.ts';

export interface FollowUpRoutesOptions {
  db: Db;
  queue: JobQueue;
  dataDir: string;
  maxOutputBytes: number;
  now?: () => Date;
}

function invalid(error: z.ZodError, what: string): ApiError {
  return {
    error: `${what}: ${error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ')}`,
  };
}

export function followUpRoutes(app: FastifyInstance, options: FollowUpRoutesOptions): void {
  const { queue, maxOutputBytes } = options;
  const store = createFollowUpStore(options);
  const now = options.now ?? (() => new Date());

  app.get<{ Params: { runId: string } }>(
    `${RUNS_PATH}/:runId/history`,
    async (req, reply): Promise<RunHistory | ApiError> => {
      // Run ids share the output id alphabet (ULIDs), so the same check keeps odd ids out of the query.
      if (!isOutputId(req.params.runId)) {
        return reply.code(404).send({ error: 'No run with this id. Reload the run list.' });
      }
      try {
        return store.history(req.params.runId);
      } catch (err) {
        if (err instanceof FollowUpError)
          return reply.code(err.statusCode).send({ error: err.message });
        throw err;
      }
    },
  );

  app.post<{ Params: { outputId: string } }>(
    `${OUTPUTS_PATH}/:outputId/followups`,
    async (req, reply): Promise<FollowUpResponse | ApiError> => {
      const parsed = followUpRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send(invalid(parsed.error, 'The follow-up was not sent'));
      }
      if (!isOutputId(req.params.outputId)) {
        return reply
          .code(404)
          .send({ error: 'No output with this id. Open it from the run list.' });
      }
      try {
        const queued = store.queue(queue, req.params.outputId, parsed.data.text);
        return reply.code(201).send({ status: 'queued', ...queued });
      } catch (err) {
        if (err instanceof FollowUpError)
          return reply.code(err.statusCode).send({ error: err.message });
        throw err;
      }
    },
  );

  app.post<{ Params: { outputId: string } }>(
    `${OUTPUTS_PATH}/:outputId/followups/manual`,
    // As for a manual run: the answer may be prose around the HTML, and JSON escaping can grow it six times.
    { bodyLimit: maxOutputBytes * 6 + 1024 * 1024 },
    async (req, reply): Promise<FollowUpResponse | ApiError> => {
      const parsed = manualFollowUpRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send(invalid(parsed.error, 'The follow-up was not saved'));
      }
      if (!isOutputId(req.params.outputId)) {
        return reply
          .code(404)
          .send({ error: 'No output with this id. Open it from the run list.' });
      }
      try {
        const { run, parent } = store.context(req.params.outputId);
        if (run.host_kind !== 'manual') {
          throw new FollowUpError(
            409,
            'This run has a T3 thread: send the follow-up there instead of pasting an answer.',
          );
        }
        const collected = collectManualAnswer(parsed.data.answer);
        if (collected.ok) {
          const bytes = Buffer.byteLength(collected.html, 'utf8');
          if (bytes > maxOutputBytes) {
            return reply.code(413).send({ error: tooLargeMessage(bytes, maxOutputBytes) });
          }
        }
        const ordinal = store.nextOrdinal(run.id);
        const text = parsed.data.text.trim();
        const stored = store.storeTurn({
          runId: run.id,
          ordinal,
          parentOutputId: parent.id,
          parentRound: parent.round,
          text,
          message: composeFollowUp(text, 'manual', parent.round),
          footerVersion: FOLLOWUP_FOOTER_VERSION,
          t3RunId: null,
          // A manual turn's request time is when the user submitted it, as for the first turn.
          requestedAt: now().toISOString(),
          reportedModel: null,
          answer: collected.ok
            ? { ...collected }
            : { ok: false, status: 'failed', error: collected.error },
          collectedVia: parsed.data.collectedVia,
        });
        if (stored.result === 'already') {
          throw new FollowUpError(
            409,
            `Turn ${ordinal} of this run was saved already. Reload the page.`,
          );
        }
        if (!collected.ok) {
          return reply.code(201).send({
            status: 'failed',
            runId: run.id,
            ordinal,
            error: collected.error,
            message: `${COLLECTION_FAILURE_MESSAGES[collected.error]} (Found: ${collected.detail}.)`,
          });
        }
        return reply.code(201).send({
          status: 'done',
          runId: run.id,
          outputId: stored.outputId!,
          ordinal,
          warnings: collected.warnings,
        });
      } catch (err) {
        if (err instanceof FollowUpError)
          return reply.code(err.statusCode).send({ error: err.message });
        throw err;
      }
    },
  );
}
