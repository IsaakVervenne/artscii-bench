import type { FastifyInstance } from 'fastify';
import type { TurnMetricsView } from '@artscii/shared/metrics';
import { isOutputId } from '@artscii/shared/render';
import { OUTPUTS_PATH, type ApiError } from '@artscii/shared/runs';
import type { Db } from '../db/database.ts';
import { turnMetricsForOutput } from './queries.ts';

export interface MetricsRoutesOptions {
  db: Db;
}

export function metricsRoutes(app: FastifyInstance, options: MetricsRoutesOptions): void {
  const { db } = options;

  app.get<{ Params: { outputId: string } }>(
    `${OUTPUTS_PATH}/:outputId/metrics`,
    async (req, reply): Promise<TurnMetricsView | ApiError> => {
      const metrics = isOutputId(req.params.outputId)
        ? turnMetricsForOutput(db, req.params.outputId)
        : undefined;
      if (!metrics) {
        return reply
          .code(404)
          .send({ error: 'No output with this id. Open it from the run list.' });
      }
      return metrics;
    },
  );
}
