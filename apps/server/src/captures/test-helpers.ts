// Helpers for the capture tests: a server with the manual-run and capture routes over a throwaway DATA_DIR, so
// outputs arrive the way the user's do. The database is in memory, so a busy disk cannot stall the setup.
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { CapturePlan } from '@artscii/shared/captures';
import { MANUAL_RUNS_PATH, type ManualRunResponse } from '@artscii/shared/runs';
import { STATE_CHANGE_HEADERS } from '@artscii/shared/security';
import { buildApp } from '../app.ts';
import { openMemoryDatabase, type Db } from '../db/database.ts';
import { runMigrations } from '../db/migrate.ts';
import { createJobQueue, type JobQueue } from '../jobs/queue.ts';
import { createStoredOutputResolver } from '../outputs/resolver.ts';
import { importPrompts } from '../prompts/import.ts';
import { createSigner, type RenderSigner } from '../render/signing.ts';
import { composeFromRow, findPromptVersion } from '../runs/prompt-version.ts';
import { runRoutes } from '../runs/routes.ts';
import { captureRoutes } from './routes.ts';
import { createCaptureStore, type CaptureStore } from './store.ts';

export interface CaptureTestServer {
  app: FastifyInstance;
  db: Db;
  dataDir: string;
  queue: JobQueue;
  store: CaptureStore;
  signer: RenderSigner;
  /** Stores `html` as a manual run's output of `slug` v1 (tulip-bloom by default) and returns the output id. */
  addOutput(html: string, slug?: string): Promise<string>;
  cleanup(): Promise<void>;
}

export async function captureTestServer(options: {
  renderOrigin: string;
  plan?: CapturePlan;
  now?: () => Date;
}): Promise<CaptureTestServer> {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'artscii-captures-'));
  const db = openMemoryDatabase();
  runMigrations(db);
  importPrompts(db);
  const signer = createSigner(Buffer.alloc(32, 5), 600);
  const queue = createJobQueue({ db, ...(options.now ? { now: options.now } : {}) });
  const store = createCaptureStore({
    db,
    dataDir,
    queue,
    signer,
    resolver: createStoredOutputResolver(db, dataDir),
    renderOrigin: options.renderOrigin,
    ...(options.plan ? { plan: options.plan } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  const app = buildApp();
  runRoutes(app, { db, dataDir, maxOutputBytes: 1024 * 1024 });
  captureRoutes(app, { store });

  async function addOutput(html: string, slug = 'tulip-bloom'): Promise<string> {
    const row = findPromptVersion(db, slug, 1)!;
    const composed = composeFromRow(row, {
      mode: 'one-shot',
      webAllowed: false,
      subagentsAllowed: false,
    });
    const res = await app.inject({
      method: 'POST',
      url: MANUAL_RUNS_PATH,
      headers: { ...STATE_CHANGE_HEADERS },
      payload: {
        slug,
        version: 1,
        mode: 'one-shot',
        webAllowed: false,
        subagentsAllowed: false,
        composedSha256: composed.sha256,
        model: 'capture test',
        family: 'claude',
        answer: `\`\`\`html\n${html}\n\`\`\`\n`,
        collectedVia: 'paste',
      },
    });
    const body = res.json<ManualRunResponse>();
    if (body.status !== 'done') throw new Error(`manual run failed: ${res.body}`);
    return body.outputId;
  }

  return {
    app,
    db,
    dataDir,
    queue,
    store,
    signer,
    addOutput,
    async cleanup() {
      await app.close();
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** The first bytes of a PNG of this size: enough for the server's checks, which read only the header. */
export function pngHeader(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'latin1');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}
