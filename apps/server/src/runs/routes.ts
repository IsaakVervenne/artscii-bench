import type { FastifyInstance } from 'fastify';
import { isOutputId } from '@artscii/shared/render';
import {
  MANUAL_RUNS_PATH,
  OUTPUTS_PATH,
  RUNS_PATH,
  manualRunRequestSchema,
  runFlagRequestSchema,
  type ApiError,
  type ManualRunResponse,
  type OutputDetail,
  type RunFlagResponse,
  type RunSummary,
} from '@artscii/shared/runs';
import type { Db } from '../db/database.ts';
import { createManualAdapter, RunRequestError } from './manual-adapter.ts';
import { getOutput, listRuns, setRunFlag } from './queries.ts';

export interface RunRoutesOptions {
  db: Db;
  dataDir: string;
  maxOutputBytes: number;
}

const RUN_LIST_LIMIT = 200;

export function runRoutes(app: FastifyInstance, options: RunRoutesOptions): void {
  const { db, dataDir, maxOutputBytes } = options;
  const adapter = createManualAdapter({ db, dataDir, maxOutputBytes });

  app.get<{ Querystring: { flagged?: string } }>(RUNS_PATH, async (req): Promise<RunSummary[]> =>
    listRuns(db, RUN_LIST_LIMIT, { includeFlagged: req.query.flagged === 'include' }),
  );

  app.post<{ Params: { runId: string } }>(
    `${RUNS_PATH}/:runId/flag`,
    async (req, reply): Promise<RunFlagResponse | ApiError> => {
      const parsed = runFlagRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error:
            'The flag could not be changed: ' +
            parsed.error.issues
              .map((i) => `${i.path.join('.') || 'body'}: ${i.message}`)
              .join('; '),
        });
      }
      const change = parsed.data.flagged
        ? { flagged: true as const, reason: parsed.data.reason || null }
        : { flagged: false as const };
      // Run ids share the output id alphabet (ULIDs), so the same check keeps odd ids out of the query.
      const result = isOutputId(req.params.runId)
        ? setRunFlag(db, req.params.runId, change)
        : ({ kind: 'not-found' } as const);
      if (result.kind === 'not-found') {
        return reply.code(404).send({ error: 'No run with this id. Reload the run list.' });
      }
      if (result.kind === 'not-manual') {
        return reply.code(409).send({
          error:
            'Only manual runs can be flagged as entered by mistake for now. ' +
            `This run is on a ${result.hostKind} host, which the flag does not cover yet.`,
        });
      }
      return { runId: req.params.runId, flag: result.flag };
    },
  );

  app.get<{ Params: { outputId: string } }>(
    `${OUTPUTS_PATH}/:outputId`,
    async (req, reply): Promise<OutputDetail | ApiError> => {
      const output = isOutputId(req.params.outputId)
        ? getOutput(db, req.params.outputId)
        : undefined;
      if (!output) {
        return reply
          .code(404)
          .send({ error: 'No output with this id. Open it from the run list.' });
      }
      return output;
    },
  );

  app.post(
    MANUAL_RUNS_PATH,
    {
      // The answer may be prose around the HTML, and JSON escaping can grow a string up to six times
      // (\u0000), so the body may be larger than the output cap. The cap itself is checked on the HTML.
      bodyLimit: maxOutputBytes * 6 + 1024 * 1024,
    },
    async (req, reply): Promise<ManualRunResponse | ApiError> => {
      const parsed = manualRunRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error:
            'The run could not be saved: ' +
            parsed.error.issues
              .map((i) => `${i.path.join('.') || 'body'}: ${i.message}`)
              .join('; '),
        });
      }
      try {
        const result = adapter.submit(parsed.data);
        return reply.code(201).send(result);
      } catch (err) {
        if (err instanceof RunRequestError) {
          return reply.code(err.statusCode).send({ error: err.message });
        }
        throw err;
      }
    },
  );
}
