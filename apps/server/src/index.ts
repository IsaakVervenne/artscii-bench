import { registerApiRoutes } from './api-routes.ts';
import { buildApp } from './app.ts';
import { loadAuthConfig } from './auth/config.ts';
import { createAuthStore } from './auth/store.ts';
import { createCaptureStore } from './captures/store.ts';
import { createCheckStore } from './checks/store.ts';
import { createLauncherDirectory } from './batches/directory.ts';
import { createFakeRunner, fakeAccountLabels, fakeLauncherEnabled } from './batches/fake-runner.ts';
import { loadConfig } from './config.ts';
import { openDatabase } from './db/database.ts';
import { runMigrations } from './db/migrate.ts';
import { createJobQueue } from './jobs/queue.ts';
import {
  buildT3CliAdapter,
  createT3Runner,
  loadRunnerConfig,
  t3RunnerEnabled,
} from './launcher/t3cli.ts';
import { createLimitGate } from './limits/gate.ts';
import { loadOutputConfig } from './outputs/config.ts';
import { createStoredOutputResolver } from './outputs/resolver.ts';
import { importPrompts } from './prompts/import.ts';
import { loadRenderConfig } from './render/config.ts';
import { loadRenderUrlKey } from './render/key.ts';
import { buildRenderApp } from './render/render-app.ts';
import { createSigner } from './render/signing.ts';
import { createScoringHandles, deriveHandleKey } from './scores/handles.ts';
import { deriveJudgeInputKey } from './judges/inputs.ts';
import { importRubrics } from './scores/import.ts';
import { loadUiBundle, resolveUiDir } from './ui/static.ts';

const config = loadConfig();
// ADR 0012: sign-in follows HOST, read once here, before anything listens.
const authConfig = loadAuthConfig(process.env, config.host);
const renderConfig = loadRenderConfig(process.env, config, authConfig);
const outputConfig = loadOutputConfig(process.env);
// The app image serves the built UI itself; in development Vite does, and this stays null.
const uiDir = resolveUiDir(process.env);
const ui = uiDir ? loadUiBundle(uiDir) : null;
const db = openDatabase(config.dataDir);
const { applied } = runMigrations(db);
const prompts = importPrompts(db);
const rubrics = importRubrics(db);

const renderKey = loadRenderUrlKey(process.env, config.dataDir);
const signer = createSigner(renderKey.key, renderConfig.urlTtlSeconds);
const resolver = createStoredOutputResolver(db, config.dataDir);
const handles = createScoringHandles(db, deriveHandleKey(renderKey.key));
// One key (ADR 0019) for judge input URLs, so the in-process runner and the runner routes agree.
const judgeInputKey = deriveJudgeInputKey(renderKey.key);

const auth = { config: authConfig, store: createAuthStore({ db }) };
const app = buildApp({ logger: true, auth });
const fake = fakeLauncherEnabled(process.env);
// The limit gate decides inside every claim which queued run may start, per account across hosts.
const limits = createLimitGate({ db, ...(fake ? { fallbackLabels: fakeAccountLabels() } : {}) });
const queue = createJobQueue({ db, admission: limits });
const directory = createLauncherDirectory({
  db,
  limitFor: (hostId, instance, key) => limits.limitFor(hostId, instance, key),
});
const fakeRunner = fake
  ? createFakeRunner({
      db,
      queue,
      directory,
      dataDir: config.dataDir,
      maxOutputBytes: outputConfig.maxBytes,
      judgeInputKey,
      log: app.log,
    })
  : null;
// ADR 0001 and ADR 0013: during development the runner can run inside the server. Off by default, because every
// check runs the `t3` CLI on this machine. Registered before the routes, so the runner routes leave its host
// alone; a T3 host with a standalone runner (runner/src/main.ts) needs no setting here.
let t3Runner: ReturnType<typeof createT3Runner> | null = null;
if (t3RunnerEnabled()) {
  const runnerConfig = loadRunnerConfig();
  const { adapter, mcpProblem } = buildT3CliAdapter(runnerConfig);
  t3Runner = createT3Runner({
    db,
    dataDir: config.dataDir,
    maxOutputBytes: outputConfig.maxBytes,
    queue,
    adapter,
    log: app.log,
    judgeInputKey,
    slots: runnerConfig.slots,
  });
  // The launch dialog offers this host and checks targets against its capabilities.
  directory.register(adapter.hostId, adapter);
  if (mcpProblem) app.log.warn({ hostId: adapter.hostId }, mcpProblem);
  app.log.info(
    { hostId: adapter.hostId, slots: runnerConfig.slots },
    'T3 runner started in the server process',
  );
}

// Static checks run on a sweep a few seconds after an output is stored; runtime checks are check jobs.
const checkStore = createCheckStore({
  db,
  dataDir: config.dataDir,
  queue,
  signer,
  resolver,
  renderOrigin: renderConfig.origin,
  log: app.log,
});
registerApiRoutes(app, {
  db,
  dataDir: config.dataDir,
  maxOutputBytes: outputConfig.maxBytes,
  auth,
  handles,
  signer,
  resolver,
  renderOrigin: renderConfig.origin,
  queue,
  directory,
  limits,
  fake,
  captureStore: createCaptureStore({
    db,
    dataDir: config.dataDir,
    queue,
    signer,
    resolver,
    renderOrigin: renderConfig.origin,
  }),
  checkStore,
  judgeInputKey,
  log: app.log,
  ui,
});
app.log.info({ dataDir: config.dataDir, migrationsApplied: applied }, 'database ready');
app.log.info(prompts, 'prompts imported');
app.log.info(rubrics, 'rubrics imported');
if (ui) app.log.info({ uiDir, assets: ui.assets.size }, 'serving the built UI on the app port');
app.log.info(
  {
    signIn: authConfig.enabled,
    secureCookie: authConfig.secureCookie,
    appOrigins: renderConfig.appOrigins,
  },
  authConfig.enabled ? 'sign-in on: the UI needs a UI token' : 'sign-in off: loopback only',
);
if (fakeRunner) {
  app.log.info(
    { hosts: fakeRunner.hostIds },
    'fake launcher on: launched runs go to the FakeAdapter',
  );
}

const renderApp = buildRenderApp({
  signer,
  resolver,
  handles,
  appOrigins: renderConfig.appOrigins,
  maxOutputBytes: outputConfig.maxBytes,
  logger: true,
});
if (renderKey.source === 'generated') {
  app.log.info({ dataDir: config.dataDir }, 'generated a new render URL key under DATA_DIR');
}

async function shutdown(): Promise<void> {
  t3Runner?.stop();
  fakeRunner?.stop();
  checkStore.stop();
  await Promise.all([app.close(), renderApp.close()]);
  db.close();
}
process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());

await app.listen({ host: config.host, port: config.port });
await renderApp.listen({ host: renderConfig.host, port: renderConfig.port });
t3Runner?.start();
fakeRunner?.start();
checkStore.start();
