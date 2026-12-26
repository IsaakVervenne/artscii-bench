import type { FastifyInstance, FastifyReply } from 'fastify';
import { isOutputId, type RenderUrl } from '@artscii/shared/render';
import type { ApiError } from '@artscii/shared/runs';
import {
  HUMAN_SCORES_PATH,
  RUBRICS_PATH,
  SCORING_QUEUE_PATH,
  SCORING_RENDER_URL_PATH,
  SCORING_SCORES_PATH,
  SEED_PATTERN,
  blindScore,
  checkCriteria,
  humanScoreRequestSchema,
  overallScore,
  scoringQueueQuerySchema,
  scoringScoreRequestSchema,
  type BlindScore,
  type CriteriaValues,
  type HumanScore,
  type RubricView,
  type ScoringQueue,
} from '@artscii/shared/scores';
import type { Db } from '../db/database.ts';
import type { RenderSigner } from '../render/signing.ts';
import type { ScoringHandles } from './handles.ts';
import {
  findRubric,
  listRubrics,
  scorableOutputTier,
  scoringQueue,
  upsertHumanScore,
} from './queries.ts';

export interface ScoreRoutesOptions {
  db: Db;
  handles: ScoringHandles;
  /** Mints render URLs for handles (ADR 0008). */
  signer: RenderSigner;
  /** Public base of the render listener, e.g. http://127.0.0.1:8788. */
  renderOrigin: string;
}

function issuesText(issues: { path: PropertyKey[]; message: string }[]): string {
  return issues.map((i) => `${i.path.map(String).join('.') || 'body'}: ${i.message}`).join('; ');
}

const NO_RUBRIC = (version: number) =>
  `No released rubric v${version}. GET ${RUBRICS_PATH} lists the released ones; reload the page.`;

const NOT_SCORABLE =
  'No scorable output with this id: failed runs have nothing to score, and runs flagged as ' +
  'entered by mistake do not count. Reload the scoring page.';

// One answer for a handle of another session, a handle the server key no longer makes, and an output that
// stopped being scorable, so a caller cannot tell them apart.
const NO_HANDLE =
  'This output is not in your scoring session any more: its run may have been flagged, or the server ' +
  'key changed. Reload the scoring page.';

type ScoreInput = { rubricVersion: number; criteria: CriteriaValues; comment: string | null };

export function scoreRoutes(app: FastifyInstance, options: ScoreRoutesOptions): void {
  const { db, handles, signer, renderOrigin } = options;

  /** Checks a score against its rubric and the output's tier and stores it; one path for both PUTs. */
  function saveScore(
    reply: FastifyReply,
    outputId: string | undefined,
    body: ScoreInput,
    blind: boolean,
    notFound: string,
  ): HumanScore | FastifyReply {
    const found = findRubric(db, body.rubricVersion);
    if (!found) return reply.code(404).send({ error: NO_RUBRIC(body.rubricVersion) });
    const tier = outputId && isOutputId(outputId) ? scorableOutputTier(db, outputId) : undefined;
    if (!outputId || !tier) return reply.code(404).send({ error: notFound });
    const rubric = found.rubric;
    const problems = checkCriteria(rubric, tier, body.criteria);
    if (problems.length > 0) {
      return reply.code(400).send({ error: `The score could not be saved: ${problems.join(' ')}` });
    }
    // checkCriteria guarantees at least one applicable number: the rubric schema gives every tier a criterion.
    const overall = overallScore(rubric, tier, body.criteria)!;
    const comment = body.comment?.trim() || null;
    return upsertHumanScore(db, {
      outputId,
      rubric: { id: found.id, version: rubric.version, criteria: rubric.criteria },
      criteria: body.criteria,
      overall,
      comment,
      blind,
    });
  }

  app.get(RUBRICS_PATH, async (): Promise<RubricView[]> => listRubrics(db));

  app.get(SCORING_QUEUE_PATH, async (req, reply): Promise<ScoringQueue | ApiError> => {
    const parsed = scoringQueueQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({
        error: `The scoring queue needs ?rubric=<N>&seed=<seed>. ${issuesText(parsed.error.issues)}`,
      });
    }
    const found = findRubric(db, parsed.data.rubric);
    if (!found) return reply.code(404).send({ error: NO_RUBRIC(parsed.data.rubric) });
    return {
      rubricVersion: found.rubric.version,
      seed: parsed.data.seed,
      items: scoringQueue(db, { id: found.id, version: found.rubric.version }, (outputId) =>
        handles.handleFor(parsed.data.seed, outputId),
      ),
    };
  });

  // Not used by scoring mode, which saves through a handle; kept for scoring an output by its id outside it.
  app.put<{ Params: { outputId: string } }>(
    `${HUMAN_SCORES_PATH}/:outputId`,
    async (req, reply): Promise<HumanScore | ApiError> => {
      const parsed = humanScoreRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: `The score could not be saved: ${issuesText(parsed.error.issues)}`,
        });
      }
      const { blind, ...body } = parsed.data;
      return saveScore(reply, req.params.outputId, body, blind, NOT_SCORABLE);
    },
  );

  // Scoring mode (ADR 0008): the handle and its seed stand in for the output id, and the answer carries no
  // timestamps. Always a blind score.
  app.put<{ Params: { handle: string } }>(
    `${SCORING_SCORES_PATH}/:handle`,
    async (req, reply): Promise<BlindScore | ApiError> => {
      const parsed = scoringScoreRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: `The score could not be saved: ${issuesText(parsed.error.issues)}`,
        });
      }
      const { seed, ...body } = parsed.data;
      const outputId = handles.resolve(seed, req.params.handle);
      const saved = saveScore(reply, outputId, body, true, NO_HANDLE);
      return 'overall' in saved ? blindScore(saved) : saved;
    },
  );

  app.get<{ Params: { handle: string }; Querystring: { seed?: unknown } }>(
    `${SCORING_RENDER_URL_PATH}/:handle`,
    async (req, reply): Promise<RenderUrl | string> => {
      const { seed } = req.query;
      const { handle } = req.params;
      const known =
        typeof seed === 'string' && SEED_PATTERN.test(seed) && handles.resolve(seed, handle);
      if (!known) {
        return reply.code(404).type('text/plain; charset=utf-8').send(NO_HANDLE);
      }
      const { path, exp } = signer.signHandle(seed, handle);
      reply.header('cache-control', 'no-store');
      return { url: `${renderOrigin}${path}`, expiresAt: new Date(exp * 1000).toISOString() };
    },
  );
}
