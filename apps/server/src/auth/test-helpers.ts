import type { FastifyInstance, FastifyServerOptions } from 'fastify';
import { STATE_CHANGE_HEADERS } from '@artscii/shared/security';
import type { CreateTokenRequest } from '@artscii/shared/auth';
import { registerApiRoutes } from '../api-routes.ts';
import { buildApp } from '../app.ts';
import { createLauncherDirectory, type LauncherDirectory } from '../batches/directory.ts';
import { createCaptureStore } from '../captures/store.ts';
import { createCheckStore } from '../checks/store.ts';
import type { Db } from '../db/database.ts';
import { createJobQueue, type JobQueue } from '../jobs/queue.ts';
import { createLimitGate } from '../limits/gate.ts';
import { migratedTestDb } from '../jobs/test-helpers.ts';
import { createStoredOutputResolver } from '../outputs/resolver.ts';
import { createSigner } from '../render/signing.ts';
import { createScoringHandles, deriveHandleKey } from '../scores/handles.ts';
import type { UiBundle } from '../ui/static.ts';
import { loadAuthConfig } from './config.ts';
import type { AuthService } from './guard.ts';
import { createAuthStore, type AuthStore } from './store.ts';

export const RENDER_ORIGIN = 'https://artscii-render.tail.test';

export interface FullApp {
  app: FastifyInstance;
  db: Db;
  store: AuthStore;
  auth: AuthService;
  queue: JobQueue;
  directory: LauncherDirectory;
  dataDir: string;
  cleanup: () => Promise<void>;
}

/**
 * The server's whole API, registered by the same `registerApiRoutes` as src/index.ts, with sign-in as `HOST`
 * would set it: `0.0.0.0` is on with Secure cookies, `127.0.0.1` is off unless `ARTSCII_AUTH=on`.
 */
export function buildFullApp(
  options: {
    host?: string;
    env?: Record<string, string>;
    logger?: FastifyServerOptions['logger'];
    now?: () => Date;
    /** How often the board stream polls and rechecks its session; the server's 1 s when left out. */
    boardPollMs?: number;
    /** The built UI, as the app image serves it. */
    ui?: UiBundle;
  } = {},
): FullApp {
  const { db, dataDir, cleanup } = migratedTestDb('artscii-auth-');
  const key = Buffer.alloc(32, 7);
  const signer = createSigner(key, 600);
  const resolver = createStoredOutputResolver(db, dataDir);
  const limits = createLimitGate({ db, ...(options.now ? { now: options.now } : {}) });
  const queue = createJobQueue({
    db,
    admission: limits,
    ...(options.now ? { now: options.now } : {}),
  });
  const store = createAuthStore({ db, ...(options.now ? { now: options.now } : {}) });
  const auth: AuthService = {
    config: loadAuthConfig(options.env ?? {}, options.host ?? '0.0.0.0'),
    store,
  };
  const app = buildApp({ auth, logger: options.logger ?? false });
  const directory = createLauncherDirectory({ db });
  registerApiRoutes(app, {
    db,
    dataDir,
    maxOutputBytes: 1024 * 1024,
    auth,
    handles: createScoringHandles(db, deriveHandleKey(key)),
    signer,
    resolver,
    renderOrigin: RENDER_ORIGIN,
    queue,
    directory,
    limits,
    fake: false,
    captureStore: createCaptureStore({
      db,
      dataDir,
      queue,
      signer,
      resolver,
      renderOrigin: RENDER_ORIGIN,
    }),
    checkStore: createCheckStore({
      db,
      dataDir,
      queue,
      signer,
      resolver,
      renderOrigin: RENDER_ORIGIN,
    }),
    ...(options.boardPollMs ? { boardPollMs: options.boardPollMs } : {}),
    ui: options.ui ?? null,
  });
  return {
    app,
    db,
    store,
    auth,
    queue,
    directory,
    dataDir,
    cleanup: async () => {
      await app.close();
      cleanup();
    },
  };
}

export function makeToken(store: AuthStore, request: CreateTokenRequest): string {
  const result = store.createToken(request);
  if (!result.ok) throw new Error(result.error);
  return result.secret;
}

/** Signs in through the real route and returns the Cookie header value for later requests. */
export async function signIn(app: FastifyInstance, token: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-in',
    headers: STATE_CHANGE_HEADERS,
    payload: { token },
  });
  if (res.statusCode !== 200) throw new Error(`sign-in failed: ${res.statusCode} ${res.body}`);
  const setCookie = String(res.headers['set-cookie']);
  return setCookie.split(';')[0]!;
}
