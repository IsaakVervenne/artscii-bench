import type { FastifyInstance } from 'fastify';
import {
  BATCHES_PATH,
  BATCH_PREVIEW_PATH,
  BOARD_EVENT,
  BOARD_PATH,
  BOARD_STREAM_PATH,
  LAUNCH_OPTIONS_PATH,
  type BoardSnapshot,
  type LaunchCreated,
  type LaunchOptions,
  type LaunchPreview,
} from '@artscii/shared/batches';
import type { StartAnywaySet } from '@artscii/shared/limits';
import { authOf } from '../auth/guard.ts';
import type { Db } from '../db/database.ts';
import type { JobQueue } from '../jobs/queue.ts';
import type { LimitGate } from '../limits/gate.ts';
import { startAnyway } from '../limits/override.ts';
import { closeHubOnShutdown, createSseHub, type SseHub } from '../sse/hub.ts';
import { boardSnapshot, markArchivedByHand, type BoardOptions } from './board.ts';
import type { LauncherDirectory } from './directory.ts';
import { LaunchRefused, launchBatch, previewLaunch } from './launch.ts';

export interface BatchRoutesOptions {
  db: Db;
  queue: JobQueue;
  directory: LauncherDirectory;
  /** The limit gate: the estimate and the board then say which runs wait and why. */
  limits?: LimitGate;
  /** True when the directory holds the fake launcher; the dialog says that nothing real runs. */
  fake?: boolean;
  now?: () => Date;
  /** For tests: how often the board stream reads the database. */
  boardPollMs?: number;
}

export function createBoardHub(options: BatchRoutesOptions): SseHub {
  return createSseHub<BoardSnapshot>({
    event: BOARD_EVENT,
    snapshot: () => boardSnapshot(options.db, boardOptions(options)),
    // generatedAt changes every read; only the content counts as a change.
    changeKey: (s) => ({ ...s, generatedAt: null }),
    ...(options.boardPollMs ? { pollMs: options.boardPollMs } : {}),
  });
}

function boardOptions(options: BatchRoutesOptions): BoardOptions {
  const { directory, limits } = options;
  return {
    hostProblem: (id) => directory.lastProblem(id),
    ...(limits ? { waits: () => limits.waits() } : {}),
    ...(options.now ? { now: options.now } : {}),
  };
}

export function batchRoutes(app: FastifyInstance, options: BatchRoutesOptions): SseHub {
  const { db, directory } = options;
  const deps = {
    db,
    queue: options.queue,
    directory,
    ...(options.limits ? { limits: options.limits } : {}),
    ...(options.now ? { now: options.now } : {}),
  };
  const hub = createBoardHub(options);
  closeHubOnShutdown(app, hub);

  app.get(LAUNCH_OPTIONS_PATH, async (): Promise<LaunchOptions> => ({
    hosts: await directory.launchHosts(),
    fake: options.fake ?? false,
  }));

  // A POST because the request is the dialog's whole state; it changes nothing.
  app.post(BATCH_PREVIEW_PATH, async (req): Promise<LaunchPreview> =>
    previewLaunch(deps, req.body),
  );

  app.post(BATCHES_PATH, async (req, reply): Promise<LaunchCreated | LaunchPreview> => {
    try {
      const created = await launchBatch(deps, req.body);
      hub.notify();
      return await reply.code(201).send(created);
    } catch (err) {
      if (!(err instanceof LaunchRefused)) throw err;
      return reply.code(err.statusCode).send(err.preview);
    }
  });

  app.get(BOARD_PATH, async (): Promise<BoardSnapshot> => boardSnapshot(db, boardOptions(options)));

  app.get(BOARD_STREAM_PATH, (req, reply) => {
    hub.handle(req, reply);
  });

  app.post<{ Params: { runId: string } }>(
    `${BOARD_PATH}/archive-pending/:runId/archived`,
    async (req, reply) => {
      const result = markArchivedByHand(db, req.params.runId);
      if (!result.ok) return reply.code(result.statusCode).send({ error: result.error });
      hub.notify();
      return reply.code(204).send();
    },
  );

  // One queued run past NO-NEW or STALE, once. A `ui` route (the default) behind the state-change header.
  app.post<{ Params: { runId: string } }>(
    `${BOARD_PATH}/runs/:runId/start-anyway`,
    async (req, reply): Promise<StartAnywaySet | { error: string }> => {
      const who = authOf(req);
      const setBy = who.kind === 'session' ? `ui token ${who.tokenId}` : who.kind;
      const now = options.now?.() ?? new Date();
      const result = startAnyway(db, options.limits, req.params.runId, setBy, now);
      if (!result.ok) return reply.code(result.statusCode).send({ error: result.error });
      hub.notify();
      return reply.code(201).send(result.set);
    },
  );

  return hub;
}
