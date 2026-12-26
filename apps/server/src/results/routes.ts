import type { FastifyInstance } from 'fastify';
import { RESULTS_PATH, resultsQuerySchema, type Results } from '@artscii/shared/results';
import type { ApiError } from '@artscii/shared/runs';
import { RUBRICS_PATH } from '@artscii/shared/scores';
import type { Db } from '../db/database.ts';
import { findRubric } from '../scores/queries.ts';
import { latestRubric, results } from './queries.ts';

export interface ResultsRoutesOptions {
  db: Db;
}

export function resultsRoutes(app: FastifyInstance, options: ResultsRoutesOptions): void {
  const { db } = options;

  app.get(RESULTS_PATH, async (req, reply): Promise<Results | ApiError> => {
    const parsed = resultsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({
        error:
          'Results take ?mode=agentic|one-shot&round=<0 or more>&rubric=<N>, all optional. ' +
          parsed.error.issues
            .map((i) => `${i.path.map(String).join('.') || 'query'}: ${i.message}`)
            .join('; '),
      });
    }
    const { mode, round, rubric: version } = parsed.data;
    let rubric = latestRubric(db);
    if (version !== undefined) {
      const found = findRubric(db, version);
      if (!found) {
        return reply.code(404).send({
          error: `No released rubric v${version}. GET ${RUBRICS_PATH} lists the released ones.`,
        });
      }
      rubric = { id: found.id, version: found.rubric.version };
    }
    return results(db, { mode, round }, rubric);
  });
}
