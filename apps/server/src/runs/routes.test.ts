import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { renderUrlApiPath } from '@artscii/shared/render';
import {
  MANUAL_HOST_ID,
  MANUAL_RUNS_PATH,
  RUNS_INCLUDE_FLAGGED_QUERY,
  RUNS_PATH,
  outputApiPath,
  runFlagApiPath,
  type ManualRunRequest,
  type ManualRunResponse,
  type OutputDetail,
  type RunFlagResponse,
  type RunSummary,
} from '@artscii/shared/runs';
import { STATE_CHANGE_HEADERS } from '@artscii/shared/security';
import { SETTINGS_SNAPSHOT_FORMAT, type BatchSettingsSnapshot } from '@artscii/shared/settings';
import { buildApp } from '../app.ts';
import { openMemoryDatabase, type Db } from '../db/database.ts';
import { runMigrations } from '../db/migrate.ts';
import { createStoredOutputResolver } from '../outputs/resolver.ts';
import type { OutputMeta } from '../outputs/storage.ts';
import { sha256 } from '../prompts/files.ts';
import { importPrompts } from '../prompts/import.ts';
import { buildRenderApp } from '../render/render-app.ts';
import { registerRenderUrlRoute } from '../render/routes.ts';
import { createSigner } from '../render/signing.ts';
import { countedRun } from './counted.ts';
import { composeFromRow, findPromptVersion } from './prompt-version.ts';
import { runRoutes } from './routes.ts';

const MAX_BYTES = 4096;
const DOC =
  '<!DOCTYPE html>\n<html><head><title>tulip</title></head><body>🌷 tulip</body></html>\n';

describe('manual runs', () => {
  let dataDir: string;
  let db: Db;
  let app: FastifyInstance;
  let render: FastifyInstance;
  let request: ManualRunRequest;
  const signer = createSigner(Buffer.alloc(32, 7), 300);

  beforeAll(() => {
    dataDir = mkdtempSync(path.join(os.tmpdir(), 'artscii-runs-'));
    db = openMemoryDatabase();
    runMigrations(db);
    importPrompts(db);
    const resolver = createStoredOutputResolver(db, dataDir);
    app = buildApp();
    runRoutes(app, { db, dataDir, maxOutputBytes: MAX_BYTES });
    registerRenderUrlRoute(app, { signer, resolver, renderOrigin: 'http://127.0.0.1:8788' });
    render = buildRenderApp({ signer, resolver, appOrigins: ['http://localhost:5173'] });

    const row = findPromptVersion(db, 'tulip-bloom', 1)!;
    const composed = composeFromRow(row, {
      mode: 'one-shot',
      webAllowed: false,
      subagentsAllowed: false,
    });
    request = {
      slug: 'tulip-bloom',
      version: 1,
      mode: 'one-shot',
      webAllowed: false,
      subagentsAllowed: false,
      composedSha256: composed.sha256,
      model: 'claude-opus-5-5 via some chat',
      // Deliberately not what the name suggests: a manual target keeps the family the user picked.
      family: 'deepseek',
      answer: `Sure!\n\`\`\`html\n${DOC}\`\`\`\n`,
      collectedVia: 'paste',
    };
  });

  afterAll(async () => {
    await Promise.all([app.close(), render.close()]);
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const post = (body: unknown, headers: Record<string, string> = { ...STATE_CHANGE_HEADERS }) =>
    app.inject({ method: 'POST', url: MANUAL_RUNS_PATH, headers, payload: body as object });

  it('has the manual host after migration', () => {
    expect(db.prepare('SELECT id, name, kind FROM host').all()).toEqual([
      { id: MANUAL_HOST_ID, name: 'manual', kind: 'manual' },
    ]);
  });

  it('stores a pasted answer as run, turn and output, with the file byte for byte', async () => {
    const res = await post(request);
    expect(res.statusCode).toBe(201);
    const body = res.json<ManualRunResponse>();
    expect(body.status).toBe('done');
    if (body.status !== 'done') return;

    const run = db.prepare('SELECT * FROM run WHERE id = ?').get(body.runId) as Record<
      string,
      unknown
    >;
    expect(run).toMatchObject({
      purpose: 'generate',
      mode: 'one-shot',
      web_allowed: 0,
      subagents_allowed: 0,
      composed_sha256: request.composedSha256,
      status: 'done',
      error: null,
      t3_thread_id: null,
    });
    const target = db.prepare('SELECT * FROM target WHERE id = ?').get(run.target_id) as Record<
      string,
      unknown
    >;
    expect(target).toMatchObject({
      host_id: MANUAL_HOST_ID,
      account_id: null,
      provider_instance_id: null,
      harness: null,
      model: 'claude-opus-5-5 via some chat',
      family: 'deepseek',
    });
    const turn = db.prepare('SELECT * FROM turn WHERE run_id = ?').get(body.runId) as Record<
      string,
      unknown
    >;
    expect(turn).toMatchObject({
      ordinal: 0,
      kind: 'initial',
      message_sha256: request.composedSha256,
      status: 'done',
      started_at: null,
      wall_ms: null,
    });

    const output = db.prepare('SELECT * FROM output WHERE id = ?').get(body.outputId) as Record<
      string,
      unknown
    >;
    const expectedPath = `outputs/tulip-bloom/v1/${body.runId}/${body.outputId}/index.html`;
    expect(output).toMatchObject({
      run_id: body.runId,
      turn_id: turn.id,
      round: 0,
      source: 'manual',
      extraction: 'fenced',
      sha256: sha256(DOC),
      bytes: Buffer.byteLength(DOC, 'utf8'),
      path: expectedPath,
      parent_output_id: null,
    });
    const file = path.join(dataDir, ...expectedPath.split('/'));
    expect(readFileSync(file)).toEqual(Buffer.from(DOC, 'utf8'));

    const meta = JSON.parse(
      readFileSync(path.join(path.dirname(file), 'meta.json'), 'utf8'),
    ) as OutputMeta;
    expect(meta).toMatchObject({
      outputId: body.outputId,
      runId: body.runId,
      prompt: { label: 'tulip-bloom@v1' },
      composedSha256: request.composedSha256,
      target: { hostId: MANUAL_HOST_ID, accountId: null, family: 'deepseek' },
      output: { round: 0, source: 'manual', extraction: 'fenced', sha256: sha256(DOC) },
      collectedVia: 'paste',
    });
  });

  it('reuses the manual target for the same model and family', async () => {
    await post(request);
    const count = db
      .prepare('SELECT COUNT(*) AS n FROM target WHERE model = ?')
      .get(request.model) as { n: number };
    expect(count.n).toBe(1);
  });

  const batchOf = (runId: string) => {
    const row = db
      .prepare<[string], { preset_id: string | null; note: string | null; settings_json: string }>(
        'SELECT b.preset_id, b.note, b.settings_json FROM batch b JOIN run r ON r.batch_id = b.id WHERE r.id = ?',
      )
      .get(runId)!;
    return { ...row, snapshot: JSON.parse(row.settings_json) as BatchSettingsSnapshot };
  };

  it('stores the batch with the same resolved snapshot as a launched batch', async () => {
    const oneShot = (await post(request)).json<ManualRunResponse>();
    const batch = batchOf(oneShot.runId);
    expect(batch.preset_id).toBeNull();
    expect(batch.note).toBeNull();
    expect(batch.snapshot).toMatchObject({
      format: SETTINGS_SNAPSHOT_FORMAT,
      preset: null,
      override: {
        'run.mode': 'one-shot',
        'run.webSearch': false,
        'run.subagents': false,
        'run.repeats': 1,
        'host.runs': MANUAL_HOST_ID,
      },
      settings: {
        'run.mode': 'one-shot',
        'run.webSearch': false,
        'run.subagents': false,
        'run.repeats': 1,
        'host.runs': MANUAL_HOST_ID,
        // Not on the form: resolved from the defaults like any other batch.
        'host.judges': null,
      },
      sources: {
        'run.mode': 'batch',
        'run.webSearch': 'batch',
        'run.repeats': 'batch',
        'host.runs': 'batch',
        'host.judges': 'default',
      },
    });
    const run = db
      .prepare('SELECT batch_id, created_at FROM run WHERE id = ?')
      .get(oneShot.runId) as {
      batch_id: string;
      created_at: string;
    };
    expect(batch.snapshot.resolvedAt).toBe(run.created_at);

    const row = findPromptVersion(db, 'tulip-bloom', 1)!;
    const agenticSettings = { mode: 'agentic', webAllowed: true, subagentsAllowed: true } as const;
    const agentic = (
      await post({
        ...request,
        ...agenticSettings,
        composedSha256: composeFromRow(row, agenticSettings).sha256,
      })
    ).json<ManualRunResponse>();
    expect(batchOf(agentic.runId).snapshot.settings).toMatchObject({
      'run.mode': 'agentic',
      'run.webSearch': true,
      'run.subagents': true,
    });
  });

  it('still lists a run whose batch has the first settings shape', async () => {
    const saved = (await post(request)).json<ManualRunResponse>();
    db.prepare(
      'UPDATE batch SET settings_json = ? WHERE id = (SELECT batch_id FROM run WHERE id = ?)',
    ).run(
      JSON.stringify({
        adapter: 'manual',
        prompts: ['tulip-bloom@v1'],
        mode: 'one-shot',
        webAllowed: false,
        subagentsAllowed: false,
        repeats: 1,
        host: MANUAL_HOST_ID,
      }),
      saved.runId,
    );
    const runs = (await app.inject({ method: 'GET', url: RUNS_PATH })).json<RunSummary[]>();
    expect(runs.find((r) => r.id === saved.runId)).toMatchObject({
      mode: 'one-shot',
      status: 'done',
    });
  });

  it('refuses the answer and stores nothing when the global settings do not hold together', async () => {
    // saveGlobalSettings refuses this; a row written by hand or by an older build is still possible.
    const now = new Date().toISOString();
    const setRow = db.prepare(
      'INSERT INTO setting (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json',
    );
    setRow.run('limits.noNew5hPct', '99', now);
    setRow.run('limits.save5hPct', '10', now);
    const count = () =>
      db
        .prepare(
          'SELECT (SELECT COUNT(*) FROM run) AS runs, (SELECT COUNT(*) FROM batch) AS batches',
        )
        .get();
    const before = count();
    try {
      const res = await post(request);
      expect(res.statusCode).toBe(400);
      expect(res.json<{ error: string }>().error).toMatch(/NO-NEW.*settings page/s);
      expect(count()).toEqual(before);
    } finally {
      db.prepare(
        "DELETE FROM setting WHERE key IN ('limits.noNew5hPct', 'limits.save5hPct')",
      ).run();
    }
  });

  it('serves the output through the API and the render listener', async () => {
    const res = await post({ ...request, answer: DOC, collectedVia: 'upload' });
    const body = res.json<ManualRunResponse>();
    if (body.status !== 'done') throw new Error('expected a stored output');

    const detail = (
      await app.inject({ method: 'GET', url: outputApiPath(body.outputId) })
    ).json<OutputDetail>();
    expect(detail).toMatchObject({
      id: body.outputId,
      extraction: 'manual',
      promptLabel: 'tulip-bloom@v1',
      mode: 'one-shot',
      webAllowed: false,
      bytes: Buffer.byteLength(DOC, 'utf8'),
      target: { hostKind: 'manual', model: request.model, family: 'deepseek', accountId: null },
    });

    const minted = await app.inject({ method: 'GET', url: renderUrlApiPath(body.outputId) });
    expect(minted.statusCode).toBe(200);
    const url = new URL(minted.json<{ url: string }>().url);
    const page = await render.inject({ method: 'GET', url: url.pathname + url.search });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('🌷 tulip');

    const runs = (await app.inject({ method: 'GET', url: RUNS_PATH })).json<RunSummary[]>();
    expect(runs[0]).toMatchObject({ id: body.runId, outputId: body.outputId, status: 'done' });
  });

  it('records a truncated answer as a failed run and turn without an output', async () => {
    const res = await post({ ...request, answer: '```html\n<!DOCTYPE html><html><body>' });
    expect(res.statusCode).toBe(201);
    const body = res.json<ManualRunResponse>();
    expect(body).toMatchObject({ status: 'failed', error: 'truncated' });
    if (body.status !== 'failed') return;
    expect(body.message).toContain('paste the whole answer');
    expect(db.prepare('SELECT status, error FROM run WHERE id = ?').get(body.runId)).toEqual({
      status: 'failed',
      error: 'truncated',
    });
    expect(db.prepare('SELECT status, error FROM turn WHERE run_id = ?').get(body.runId)).toEqual({
      status: 'failed',
      error: 'truncated',
    });
    expect(db.prepare('SELECT COUNT(*) AS n FROM output WHERE run_id = ?').get(body.runId)).toEqual(
      {
        n: 0,
      },
    );
  });

  it('refuses HTML over the size cap and stores nothing', async () => {
    const before = db.prepare('SELECT COUNT(*) AS n FROM run').get() as { n: number };
    const big = DOC.replace('tulip</body>', `${'x'.repeat(MAX_BYTES)}</body>`);
    const res = await post({ ...request, answer: big });
    expect(res.statusCode).toBe(413);
    expect(res.json<{ error: string }>().error).toMatch(/up to 4 KB.*OUTPUT_MAX_BYTES/s);
    expect(db.prepare('SELECT COUNT(*) AS n FROM run').get()).toEqual(before);
  });

  it('refuses a composed hash that does not match the settings', async () => {
    const res = await post({ ...request, mode: 'agentic', webAllowed: true });
    expect(res.statusCode).toBe(409);
    expect(res.json<{ error: string }>().error).toContain('Copy the prompt shown now');
  });

  it('refuses an unknown prompt version, a missing model and a missing header', async () => {
    expect((await post({ ...request, version: 99 })).statusCode).toBe(404);
    const noModel = await post({ ...request, model: '   ' });
    expect(noModel.statusCode).toBe(400);
    expect(noModel.json<{ error: string }>().error).toContain('name the model');
    expect((await post(request, {})).statusCode).toBe(403);
  });

  it('answers 404 for an unknown output', async () => {
    const res = await app.inject({ method: 'GET', url: outputApiPath('01NOSUCHOUTPUT') });
    expect(res.statusCode).toBe(404);
  });

  it('does not resolve a stored path outside DATA_DIR/outputs', async () => {
    const res = await post(request);
    const body = res.json<ManualRunResponse>();
    if (body.status !== 'done') throw new Error('expected a stored output');
    const resolver = createStoredOutputResolver(db, dataDir);
    expect(await resolver.resolve(body.outputId)).not.toBeNull();
    // Paths to files that exist, so only the guard (not a failed stat) can return null. The test database is in
    // memory, so a stand-in takes the real database file's place in DATA_DIR.
    writeFileSync(path.join(dataDir, 'artscii.sqlite'), 'not the database');
    for (const escape of ['outputs/../artscii.sqlite', path.join(dataDir, 'artscii.sqlite')]) {
      db.prepare('UPDATE output SET path = ? WHERE id = ?').run(escape, body.outputId);
      expect(await resolver.resolve(body.outputId), escape).toBeNull();
    }
    expect(existsSync(path.join(dataDir, 'artscii.sqlite'))).toBe(true);
  });

  describe('flag as entered by mistake', () => {
    const flag = (runId: string, body: unknown, headers = { ...STATE_CHANGE_HEADERS }) =>
      app.inject({ method: 'POST', url: runFlagApiPath(runId), headers, payload: body as object });
    const listed = async (query = '') =>
      (await app.inject({ method: 'GET', url: RUNS_PATH + query })).json<RunSummary[]>();

    it('hides a flagged run from the list and stats, keeps rows and files, and undoes', async () => {
      const saved = (await post(request)).json<ManualRunResponse>();
      if (saved.status !== 'done') throw new Error('expected a stored output');
      const file = path.join(
        dataDir,
        ...(
          db.prepare('SELECT path FROM output WHERE id = ?').get(saved.outputId) as { path: string }
        ).path.split('/'),
      );

      const res = await flag(saved.runId, { flagged: true, reason: '  wrong prompt version ' });
      expect(res.statusCode).toBe(200);
      const body = res.json<RunFlagResponse>();
      expect(body).toMatchObject({ runId: saved.runId, flag: { reason: 'wrong prompt version' } });
      expect(Number.isNaN(Date.parse(body.flag!.at))).toBe(false);

      expect((await listed()).map((r) => r.id)).not.toContain(saved.runId);
      const all = await listed(`?${RUNS_INCLUDE_FLAGGED_QUERY}`);
      expect(all.find((r) => r.id === saved.runId)?.flag).toEqual(body.flag);
      const detail = (
        await app.inject({ method: 'GET', url: outputApiPath(saved.outputId) })
      ).json<OutputDetail>();
      expect(detail.runFlag).toEqual(body.flag);

      // The helper later stats units use leaves the run out; nothing was deleted.
      const counted = db
        .prepare(`SELECT COUNT(*) AS n FROM run r WHERE r.id = ? AND ${countedRun('r')}`)
        .get(saved.runId) as { n: number };
      expect(counted.n).toBe(0);
      expect(
        db.prepare('SELECT COUNT(*) AS n FROM output WHERE run_id = ?').get(saved.runId),
      ).toEqual({ n: 1 });
      expect(existsSync(file)).toBe(true);

      // Flagging again keeps the first time and reason.
      const again = (
        await flag(saved.runId, { flagged: true, reason: 'other' })
      ).json<RunFlagResponse>();
      expect(again.flag).toEqual(body.flag);

      const undo = await flag(saved.runId, { flagged: false });
      expect(undo.statusCode).toBe(200);
      expect(undo.json<RunFlagResponse>().flag).toBeNull();
      expect((await listed()).find((r) => r.id === saved.runId)?.flag).toBeNull();
    });

    it('flags a failed run, which has no output, and stores an empty reason as null', async () => {
      const failed = (await post({ ...request, answer: 'no html here' })).json<ManualRunResponse>();
      const res = await flag(failed.runId, { flagged: true, reason: '   ' });
      expect(res.json<RunFlagResponse>().flag?.reason).toBeNull();
      expect(
        db.prepare('SELECT status, flag_reason FROM run WHERE id = ?').get(failed.runId),
      ).toEqual({ status: 'failed', flag_reason: null });
    });

    it('refuses a missing header, a bad body, an unknown run and a run that is not manual', async () => {
      const saved = (await post(request)).json<ManualRunResponse>();
      expect((await flag(saved.runId, { flagged: true }, {})).statusCode).toBe(403);
      const bad = await flag(saved.runId, { flagged: true, reason: 'x'.repeat(501) });
      expect(bad.statusCode).toBe(400);
      expect(bad.json<{ error: string }>().error).toContain('The flag could not be changed');
      expect((await flag(saved.runId, { flagged: false, reason: 'x' })).statusCode).toBe(400);
      expect((await flag('01NOSUCHRUN', { flagged: true })).statusCode).toBe(404);
      expect((await flag('..%2F..', { flagged: true })).statusCode).toBe(404);

      // A T3 host and target made by hand: P2 adds the real ones.
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO host (id, name, kind, created_at) VALUES ('h-t3', 'notebook', 't3', ?)`,
      ).run(now);
      db.prepare(
        `INSERT INTO target (id, host_id, provider_instance_id, model, family, label, created_at)
         VALUES ('t-t3', 'h-t3', 'claudeAgent', 'some-model', 'claude', 'some-model', ?)`,
      ).run(now);
      db.prepare(
        `INSERT INTO run (id, batch_id, prompt_version_id, target_id, purpose, mode, web_allowed,
                          subagents_allowed, composed_sha256, status, created_at)
         SELECT 'r-t3', batch_id, prompt_version_id, 't-t3', purpose, mode, web_allowed,
                subagents_allowed, composed_sha256, 'done', ?
         FROM run WHERE id = ?`,
      ).run(now, saved.runId);
      const t3 = await flag('r-t3', { flagged: true });
      expect(t3.statusCode).toBe(409);
      expect(t3.json<{ error: string }>().error).toContain('Only manual runs');
      expect(db.prepare(`SELECT flagged_at FROM run WHERE id = 'r-t3'`).get()).toEqual({
        flagged_at: null,
      });
    });
  });
});
