import type { FastifyInstance } from 'fastify';
import { accountRoutes } from './accounts/routes.ts';
import type { AuthService } from './auth/guard.ts';
import { authRoutes } from './auth/routes.ts';
import type { LauncherDirectory } from './batches/directory.ts';
import { batchRoutes } from './batches/routes.ts';
import { captureRoutes } from './captures/routes.ts';
import type { CaptureStore } from './captures/store.ts';
import { checkRoutes } from './checks/routes.ts';
import type { CheckStore } from './checks/store.ts';
import type { Db } from './db/database.ts';
import { exportRoutes } from './exports/routes.ts';
import { createExportStore } from './exports/store.ts';
import { followUpRoutes } from './followups/routes.ts';
import { judgeRoutes } from './judges/routes.ts';
import type { JobQueue } from './jobs/queue.ts';
import type { LimitGate } from './limits/gate.ts';
import { limitRoutes } from './limits/routes.ts';
import { metricsRoutes } from './metrics/routes.ts';
import { promptLibraryRoutes } from './prompts/library.ts';
import { promptRoutes } from './prompts/routes.ts';
import type { OutputResolver } from './render/resolver.ts';
import { registerRenderUrlRoute } from './render/routes.ts';
import type { RenderSigner } from './render/signing.ts';
import { resultsRoutes } from './results/routes.ts';
import { runnerRoutes } from './runner-api/routes.ts';
import { runRoutes } from './runs/routes.ts';
import type { ScoringHandles } from './scores/handles.ts';
import { scoreRoutes } from './scores/routes.ts';
import { settingsRoutes } from './settings/routes.ts';
import { uiRoutes, type UiBundle } from './ui/static.ts';

export interface ApiRouteDeps {
  db: Db;
  dataDir: string;
  maxOutputBytes: number;
  auth: AuthService;
  handles: ScoringHandles;
  signer: RenderSigner;
  resolver: OutputResolver;
  renderOrigin: string;
  queue: JobQueue;
  directory: LauncherDirectory;
  limits: LimitGate;
  fake: boolean;
  captureStore: CaptureStore;
  checkStore: CheckStore;
  /** Signs judge input URLs (ADR 0019); the in-process runner gets the same key. Random when left out (tests). */
  judgeInputKey?: Buffer;
  log?: { info(obj: object, msg: string): void };
  /** For tests: how often the board stream reads the database (and rechecks its session); 1 s by default. */
  boardPollMs?: number;
  /** The built UI, served on `/` and `/assets/*` when ARTSCII_UI_DIR is set (ADR 0020); null in development. */
  ui?: UiBundle | null;
}

/**
 * Every API route of the server, in one place, so the auth test registers exactly what `src/index.ts` serves
 * and fails when a new route opens without sign-in (auth/routes-auth.test.ts).
 */
export function registerApiRoutes(app: FastifyInstance, deps: ApiRouteDeps): void {
  const { db, renderOrigin } = deps;
  authRoutes(app, { auth: deps.auth, renderOrigin });
  promptRoutes(app, { db });
  // The Prompts page, read-only.
  promptLibraryRoutes(app, { db });
  runRoutes(app, { db, dataDir: deps.dataDir, maxOutputBytes: deps.maxOutputBytes });
  scoreRoutes(app, { db, handles: deps.handles, signer: deps.signer, renderOrigin });
  resultsRoutes(app, { db });
  metricsRoutes(app, { db });
  settingsRoutes(app, { db });
  accountRoutes(app, { db });
  batchRoutes(app, {
    db,
    queue: deps.queue,
    directory: deps.directory,
    limits: deps.limits,
    fake: deps.fake,
    ...(deps.boardPollMs ? { boardPollMs: deps.boardPollMs } : {}),
  });
  limitRoutes(app, { limits: deps.limits });
  followUpRoutes(app, {
    db,
    queue: deps.queue,
    dataDir: deps.dataDir,
    maxOutputBytes: deps.maxOutputBytes,
  });
  // One AI judge run for one output, and an output's judge runs (ADR 0019).
  judgeRoutes(app, { db, dataDir: deps.dataDir, queue: deps.queue, directory: deps.directory });
  registerRenderUrlRoute(app, { signer: deps.signer, resolver: deps.resolver, renderOrigin });
  // The capture worker (workers/capture) claims capture jobs here; a separate process, ADR 0011.
  captureRoutes(app, { store: deps.captureStore, ...(deps.log ? { log: deps.log } : {}) });
  // Check jobs for the same worker, check results and re-runs (ADR 0014).
  checkRoutes(app, { store: deps.checkStore, ...(deps.log ? { log: deps.log } : {}) });
  // GIF and MP4 exports, asked for on the export page and recorded by the same worker (ADR 0016).
  exportRoutes(app, {
    store: createExportStore({
      db,
      dataDir: deps.dataDir,
      queue: deps.queue,
      signer: deps.signer,
      resolver: deps.resolver,
      renderOrigin,
    }),
    ...(deps.log ? { log: deps.log } : {}),
  });
  // The standalone runner's API behind runner tokens (ADR 0012, ADR 0013).
  runnerRoutes(app, {
    db,
    queue: deps.queue,
    dataDir: deps.dataDir,
    maxOutputBytes: deps.maxOutputBytes,
    directory: deps.directory,
    ...(deps.judgeInputKey ? { judgeInputKey: deps.judgeInputKey } : {}),
  });
  // The built UI in the app image. Public files, no data (ADR 0020); not under /api.
  if (deps.ui) uiRoutes(app, deps.ui);
}
