// The judge routes of the UI: queue one AI judge run for one output, and list an output's judge runs. Both
// are `ui` routes (no `config.auth`), registered through registerApiRoutes like every API route (ADR 0012).
//
// A judge run gets its own batch, so its settings are stored like any batch's (ADR 0009): the judge panel member
// and the judge host it resolved on, and the judge turn's timeout. The judge's model and reasoning level come from
// that panel member (`judge.panel` in Settings), resolved on the judge host to a target whose options carry the
// level; this is not the launch dialog's target choice, which cannot set effort yet.
import type { FastifyInstance } from 'fastify';
import type { LaunchInstance } from '@artscii/shared/batches';
import {
  JUDGE_RUNS_PATH,
  OUTPUT_JUDGE_RUNS_ROUTE,
  judgeRunRequestSchema,
  type JudgeRunView,
} from '@artscii/shared/judges';
import type { LauncherDirectory } from '../batches/directory.ts';
import { labelChecker } from '../batches/launch.ts';
import { resolvePanel } from '../batches/panel.ts';
import type { Db } from '../db/database.ts';
import type { JobQueue } from '../jobs/queue.ts';
import { SettingsError, createBatch, resolveBatchSettings } from '../settings/service.ts';
import { createJudgeInputSigner } from './inputs.ts';
import { JudgeError, createJudgeStore } from './store.ts';

export interface JudgeRoutesOptions {
  db: Db;
  dataDir: string;
  queue: JobQueue;
  directory: LauncherDirectory;
  now?: () => Date;
}

function issuesText(issues: { path: PropertyKey[]; message: string }[]): string {
  return issues.map((i) => `${i.path.map(String).join('.') || 'body'}: ${i.message}`).join('; ');
}

export function judgeRoutes(app: FastifyInstance, options: JudgeRoutesOptions): void {
  const { db, directory } = options;
  const now = options.now ?? (() => new Date());
  // This store never hands out input URLs (the runner service does), so its signer's key does not matter.
  const store = createJudgeStore({
    db,
    dataDir: options.dataDir,
    queue: options.queue,
    signer: createJudgeInputSigner(),
    now,
  });

  app.post(JUDGE_RUNS_PATH, async (req, reply) => {
    const parsed = judgeRunRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: `Bad request: ${issuesText(parsed.error.issues)}.` });
    }
    const memberIndex = parsed.data.member ?? 0;
    let settings;
    try {
      settings = resolveBatchSettings(db, {}, now()).settings;
    } catch (err) {
      if (err instanceof SettingsError)
        return reply.code(err.statusCode).send({ error: err.message });
      throw err;
    }
    const member = settings['judge.panel'][memberIndex];
    if (!member) {
      return reply.code(400).send({
        error: `The judge panel in Settings has no member ${memberIndex + 1}. Add one under Judges, or pick another.`,
      });
    }
    const judgeHost = settings['host.judges'];
    const reports = new Map(
      await Promise.all(
        directory.hostIds().map(async (id) => [id, await directory.report(id)] as const),
      ),
    );
    const knownLabels = [...reports].flatMap(([hostId, r]) =>
      r.instances.map((i) => ({ hostId, accountLabel: i.accountLabel })),
    );
    const instances: LaunchInstance[] | null =
      judgeHost === null ? null : (reports.get(judgeHost)?.instances ?? null);
    const [resolved] = resolvePanel([member], {
      judgeHostId: judgeHost,
      instances,
      knownLabels,
      checkLabel: labelChecker(db, knownLabels),
    });
    if (!resolved?.ok) {
      return reply
        .code(409)
        .send({ error: resolved?.message ?? 'The panel member did not resolve.' });
    }
    try {
      const queued = db.transaction(() => {
        const batch = createBatch(
          db,
          { note: `AI judge run for output ${parsed.data.outputId}` },
          now(),
        );
        return store.queueJudgeRun({
          outputId: parsed.data.outputId,
          judge: resolved.judge,
          batchId: batch.id,
          timeoutMs: batch.snapshot.settings['timeouts.judgeMin'] * 60_000,
        });
      })();
      return reply.code(201).send(queued);
    } catch (err) {
      if (err instanceof JudgeError) return reply.code(err.status).send({ error: err.message });
      if (err instanceof SettingsError)
        return reply.code(err.statusCode).send({ error: err.message });
      throw err;
    }
  });

  app.get<{ Params: { outputId: string } }>(
    OUTPUT_JUDGE_RUNS_ROUTE,
    async (req): Promise<{ runs: JudgeRunView[] }> => ({ runs: store.runsOf(req.params.outputId) }),
  );
}
