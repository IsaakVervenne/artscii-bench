// Helpers for the check tests: the capture test server (manual runs over a throwaway DATA_DIR) plus the check
// store and its routes, so outputs arrive the way the user's do.
import type { CheckPlan } from '@artscii/shared/checks';
import { captureTestServer, type CaptureTestServer } from '../captures/test-helpers.ts';
import { createStoredOutputResolver } from '../outputs/resolver.ts';
import { checkRoutes } from './routes.ts';
import { createCheckStore, type CheckStore } from './store.ts';

export interface CheckTestServer extends CaptureTestServer {
  checks: CheckStore;
}

export async function checkTestServer(options: {
  renderOrigin: string;
  plan?: Omit<CheckPlan, 'skip'>;
  now?: () => Date;
}): Promise<CheckTestServer> {
  const server = await captureTestServer({
    renderOrigin: options.renderOrigin,
    ...(options.now ? { now: options.now } : {}),
  });
  const checks = createCheckStore({
    db: server.db,
    dataDir: server.dataDir,
    queue: server.queue,
    signer: server.signer,
    resolver: createStoredOutputResolver(server.db, server.dataDir),
    renderOrigin: options.renderOrigin,
    ...(options.plan ? { plan: options.plan } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  checkRoutes(server.app, { store: checks });
  const cleanup = server.cleanup;
  return {
    ...server,
    checks,
    async cleanup() {
      checks.stop();
      await cleanup();
    },
  };
}
