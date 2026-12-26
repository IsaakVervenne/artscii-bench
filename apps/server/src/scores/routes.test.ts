import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MANUAL_RUNS_PATH, runFlagApiPath, type ManualRunResponse } from '@artscii/shared/runs';
import { isRenderUrl } from '@artscii/shared/render';
import {
  RUBRICS_PATH,
  SCORING_QUEUE_PATH,
  humanScorePath,
  scoringRenderUrlPath,
  scoringScorePath,
  type BlindScore,
  type HumanScore,
  type HumanScoreRequest,
  type RubricView,
  type ScoringQueue,
  type ScoringScoreRequest,
} from '@artscii/shared/scores';
import { STATE_CHANGE_HEADERS } from '@artscii/shared/security';
import { buildApp } from '../app.ts';
import { openMemoryDatabase, type Db } from '../db/database.ts';
import { runMigrations } from '../db/migrate.ts';
import { importPrompts } from '../prompts/import.ts';
import { createSigner } from '../render/signing.ts';
import { composeFromRow, findPromptVersion } from '../runs/prompt-version.ts';
import { runRoutes } from '../runs/routes.ts';
import { createScoringHandles, deriveHandleKey, type ScoringHandles } from './handles.ts';
import { importRubrics } from './import.ts';
import { scoreRoutes } from './routes.ts';

const DOC = '<!DOCTYPE html>\n<html><head><title>x</title></head><body>art</body></html>\n';
const RENDER_ORIGIN = 'http://127.0.0.1:8788';
const KEY = Buffer.alloc(32, 7);
const signer = createSigner(KEY, 600);
/** A ULID as `ulid` writes it: 26 Crockford base32 characters, the first ten the time. */
const ULID = /[0-7][0-9A-HJKMNP-TV-Z]{25}/;

describe('blind scoring API', () => {
  let dataDir: string;
  let db: Db;
  let app: FastifyInstance;
  let handles: ScoringHandles;
  /** Output ids by prompt slug, in the order the runs were made. */
  const outputs: Record<string, string[]> = {};
  let failedRunId: string;

  async function manualRun(slug: string, model: string, answer: string) {
    const row = findPromptVersion(db, slug, 1)!;
    const flags = { mode: 'one-shot' as const, webAllowed: false, subagentsAllowed: false };
    const res = await app.inject({
      method: 'POST',
      url: MANUAL_RUNS_PATH,
      headers: STATE_CHANGE_HEADERS,
      payload: {
        slug,
        version: 1,
        ...flags,
        composedSha256: composeFromRow(row, flags).sha256,
        model,
        family: 'other',
        answer,
        collectedVia: 'paste',
      },
    });
    return res.json<ManualRunResponse>();
  }

  beforeAll(async () => {
    dataDir = mkdtempSync(path.join(os.tmpdir(), 'artscii-scores-'));
    db = openMemoryDatabase();
    runMigrations(db);
    importPrompts(db);
    importRubrics(db);
    app = buildApp();
    runRoutes(app, { db, dataDir, maxOutputBytes: 64 * 1024 });
    handles = createScoringHandles(db, deriveHandleKey(KEY));
    scoreRoutes(app, { db, handles, signer, renderOrigin: RENDER_ORIGIN });
    for (const [slug, model] of [
      ['tulip-bloom', 'model-a'],
      ['tulip-bloom', 'model-b'],
      ['owl-at-dusk', 'model-a'],
      ['koi-pond', 'model-b'],
    ] as const) {
      const res = await manualRun(slug, model, DOC);
      if (res.status !== 'done') throw new Error('setup run failed');
      (outputs[slug] ??= []).push(res.outputId);
    }
    const failed = await manualRun('tulip-bloom', 'model-c', 'no html in this answer');
    if (failed.status !== 'failed') throw new Error('setup run should fail');
    failedRunId = failed.runId;
  });

  afterAll(async () => {
    await app.close();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const queue = async (seed: string) => {
    const res = await app.inject({ url: `${SCORING_QUEUE_PATH}?rubric=1&seed=${seed}` });
    expect(res.statusCode).toBe(200);
    return res.json<ScoringQueue>();
  };
  /** The output ids behind a session's handles, in queue order: the test holds the key, the browser not. */
  const queuedIds = async (seed: string) =>
    (await queue(seed)).items.map((i) => handles.resolve(seed, i.handle));
  const put = (outputId: string, body: unknown, headers = STATE_CHANGE_HEADERS) =>
    app.inject({ method: 'PUT', url: humanScorePath(outputId), headers, payload: body as object });
  const putBlind = (handle: string, body: unknown, headers = STATE_CHANGE_HEADERS) =>
    app.inject({ method: 'PUT', url: scoringScorePath(handle), headers, payload: body as object });

  const animated: HumanScoreRequest = {
    rubricVersion: 1,
    criteria: {
      fidelity: 5,
      'glyph-craft': 4,
      'visual-appeal': 3,
      motion: 3,
      interaction: 'n/a',
      conversion: 'n/a',
      technical: 2,
      originality: 1,
    },
    comment: '  petals overlap  ',
    blind: true,
  };

  it('lists rubric v1 with its eight criteria', async () => {
    const res = await app.inject({ url: RUBRICS_PATH });
    const rubrics = res.json<RubricView[]>();
    expect(rubrics.map((r) => r.label)).toEqual(['v1']);
    expect(rubrics[0]!.criteria).toHaveLength(8);
  });

  it('offers every finished output once, with no model, target, thread, run or time field names', async () => {
    const q = await queue('seed1');
    expect((await queuedIds('seed1')).sort()).toEqual(Object.values(outputs).flat().sort());
    const failedOutputs = db
      .prepare('SELECT id FROM output WHERE run_id = ?')
      .all(failedRunId) as unknown[];
    expect(failedOutputs).toEqual([]);
    for (const item of q.items) {
      expect(Object.keys(item).sort()).toEqual([
        'handle',
        'promptLabel',
        'promptTitle',
        'score',
        'slug',
        'tier',
        'version',
      ]);
    }
    const text = JSON.stringify(q);
    expect(text).not.toMatch(/model-[abc]|manual|runId|thread|target|createdAt|updatedAt/);
  });

  it('carries no output id, ULID or time: only handles, which differ per seed', async () => {
    const id = outputs['tulip-bloom']![0]!;
    expect((await put(id, animated)).statusCode).toBe(200);
    const a = await queue('seed-a');
    const b = await queue('seed-b');
    for (const q of [a, b]) {
      const text = JSON.stringify(q);
      for (const known of Object.values(outputs).flat()) expect(text).not.toContain(known);
      expect(text).not.toMatch(ULID);
      expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
      expect(q.items.every((i) => /^[A-Za-z0-9_-]{22}$/.test(i.handle))).toBe(true);
    }
    const handlesA = new Set(a.items.map((i) => i.handle));
    expect(b.items.some((i) => handlesA.has(i.handle))).toBe(false);
    expect(a.items.some((i) => i.score !== null)).toBe(true);
    db.prepare('DELETE FROM score').run();
  });

  it('orders a session by handle, which the seed alone cannot undo', async () => {
    const q = await queue('order-seed');
    const sorted = q.items.map((i) => i.handle).sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
    expect(q.items.map((i) => i.handle)).toEqual(sorted);
  });

  it('keeps the order for a seed and changes it with another seed', async () => {
    const order = (q: ScoringQueue) => q.items.map((i) => handles.resolve(q.seed, i.handle));
    const a = order(await queue('keep-me'));
    expect(order(await queue('keep-me'))).toEqual(a);
    const others = await Promise.all(['s2', 's3', 's4', 's5', 's6'].map(queue));
    expect(others.some((q) => order(q).join() !== a.join())).toBe(true);
  });

  it('refuses a queue request without a usable seed or for a rubric that is not released', async () => {
    expect((await app.inject({ url: `${SCORING_QUEUE_PATH}?rubric=1` })).statusCode).toBe(400);
    expect((await app.inject({ url: `${SCORING_QUEUE_PATH}?rubric=1&seed=a/b` })).statusCode).toBe(
      400,
    );
    const missing = await app.inject({ url: `${SCORING_QUEUE_PATH}?rubric=9&seed=x` });
    expect(missing.statusCode).toBe(404);
    expect(missing.json<{ error: string }>().error).toContain('No released rubric v9');
  });

  it('stores one score per output, and re-scoring edits the same row', async () => {
    const id = outputs['tulip-bloom']![0]!;
    const first = await put(id, animated);
    expect(first.statusCode).toBe(200);
    const saved = first.json<HumanScore>();
    // (5*1.5 + 4 + 3*1.5 + 3 + 2 + 1) / 7 = 3.142857 -> 53.57
    expect(saved.overall).toBeCloseTo(53.571, 2);
    expect(saved).toMatchObject({ rubricVersion: 1, comment: 'petals overlap', blind: true });

    const again = await put(id, {
      ...animated,
      criteria: { ...animated.criteria, originality: 5 },
      comment: '',
      blind: false,
    });
    expect(again.statusCode).toBe(200);
    const edited = again.json<HumanScore>();
    expect(edited.createdAt).toBe(saved.createdAt);
    expect(edited.comment).toBeNull();

    const rows = db
      .prepare(
        'SELECT judge_id, overall, blind, comment, criteria_json, judge_run_id, same_family FROM score WHERE output_id = ?',
      )
      .all(id) as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      judge_id: 'human',
      blind: 0,
      comment: null,
      judge_run_id: null,
      same_family: null,
    });
    expect(Object.keys(JSON.parse(rows[0]!.criteria_json as string))).toEqual([
      'fidelity',
      'glyph-craft',
      'visual-appeal',
      'motion',
      'interaction',
      'conversion',
      'technical',
      'originality',
    ]);

    const item = (await queue('x')).items.find((i) => handles.resolve('x', i.handle) === id)!;
    expect(item.score?.criteria.originality).toBe(5);
  });

  it('checks the values against the tier of the prompt', async () => {
    const owl = outputs['owl-at-dusk']![0]!; // static: motion does not apply
    const wrong = await put(owl, animated);
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json<{ error: string }>().error).toContain(
      'Motion does not apply to static pieces and must be n/a.',
    );
    const ok = await put(owl, { ...animated, criteria: { ...animated.criteria, motion: 'n/a' } });
    expect(ok.statusCode).toBe(200);

    const koi = outputs['koi-pond']![0]!; // interactive: interaction applies
    const missing = await put(koi, animated);
    expect(missing.json<{ error: string }>().error).toContain(
      'Interaction applies to interactive pieces: pick a score from 1 to 5.',
    );
  });

  it('refuses a malformed body, an unknown output and a missing state-change header', async () => {
    const id = outputs['tulip-bloom']![1]!;
    expect((await put(id, { ...animated, criteria: { fidelity: 7 } })).statusCode).toBe(400);
    expect((await put(id, { ...animated, rubricVersion: 2 })).statusCode).toBe(404);
    expect((await put('01NOTANOUTPUT', animated)).statusCode).toBe(404);
    expect((await put(id, animated, {})).statusCode).toBe(403);
    expect(db.prepare('SELECT count(*) AS n FROM score WHERE output_id = ?').get(id)).toEqual({
      n: 0,
    });
  });

  it('does not offer or accept a run that is no longer finished', async () => {
    const id = outputs['koi-pond']![0]!;
    db.prepare(
      `UPDATE run SET status = 'failed' WHERE id = (SELECT run_id FROM output WHERE id = ?)`,
    ).run(id);
    expect(await queuedIds('x')).not.toContain(id);
    const res = await put(id, { ...animated, criteria: { ...animated.criteria, interaction: 3 } });
    expect(res.statusCode).toBe(404);
    expect(res.json<{ error: string }>().error).toContain('failed runs have nothing to score');
  });

  it('leaves a run flagged as entered by mistake out of the queue until the flag is undone', async () => {
    const run = await manualRun('owl-at-dusk', 'model-flagged', DOC);
    if (run.status !== 'done') throw new Error('expected a stored output');
    const flag = (flagged: boolean) =>
      app.inject({
        method: 'POST',
        url: runFlagApiPath(run.runId),
        headers: STATE_CHANGE_HEADERS,
        payload: { flagged },
      });
    expect(await queuedIds('x')).toContain(run.outputId);
    const handle = handles.handleFor('x', run.outputId);

    expect((await flag(true)).statusCode).toBe(200);
    expect(await queuedIds('x')).not.toContain(run.outputId);
    expect(handles.resolve('x', handle)).toBeUndefined();
    const res = await put(run.outputId, {
      ...animated,
      criteria: { ...animated.criteria, interaction: 'n/a' },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json<{ error: string }>().error).toContain('flagged as entered by mistake');

    expect((await flag(false)).statusCode).toBe(200);
    expect(await queuedIds('x')).toContain(run.outputId);
  });

  describe('scoring through a handle (ADR 0008)', () => {
    const blindBody = (seed: string): ScoringScoreRequest => ({
      seed,
      rubricVersion: animated.rubricVersion,
      criteria: animated.criteria,
      comment: animated.comment,
    });

    it('stores the same row as scoring by id, always blind, and answers without timestamps', async () => {
      const id = outputs['tulip-bloom']![1]!;
      const item = (await queue('handle-1')).items.find(
        (i) => handles.resolve('handle-1', i.handle) === id,
      )!;
      const res = await putBlind(item.handle, blindBody('handle-1'));
      expect(res.statusCode).toBe(200);
      const saved = res.json<BlindScore>();
      expect(Object.keys(saved).sort()).toEqual([
        'blind',
        'comment',
        'criteria',
        'overall',
        'rubricVersion',
      ]);
      expect(saved).toMatchObject({ rubricVersion: 1, comment: 'petals overlap', blind: true });
      expect(saved.overall).toBeCloseTo(53.571, 2);
      expect(res.body).not.toContain(id);

      // A save through another seed's handle for the same output edits the same row.
      const other = handles.handleFor('handle-2', id);
      const again = await putBlind(other, {
        ...blindBody('handle-2'),
        criteria: { ...animated.criteria, originality: 5 },
      });
      expect(again.statusCode).toBe(200);
      const rows = db
        .prepare('SELECT judge_id, blind, criteria_json FROM score WHERE output_id = ?')
        .all(id) as Record<string, unknown>[];
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ judge_id: 'human', blind: 1 });
      expect(JSON.parse(rows[0]!.criteria_json as string).originality).toBe(5);
    });

    it('does not resolve a handle under another seed, for saving or rendering', async () => {
      const id = outputs['owl-at-dusk']![0]!;
      db.prepare('DELETE FROM score WHERE output_id = ?').run(id); // scored by an earlier test
      const handle = handles.handleFor('seed-one', id);
      expect(handles.resolve('seed-one', handle)).toBe(id);
      expect(handles.resolve('seed-two', handle)).toBeUndefined();

      const wrongSeed = await putBlind(handle, {
        ...blindBody('seed-two'),
        criteria: { ...animated.criteria, motion: 'n/a' },
      });
      expect(wrongSeed.statusCode).toBe(404);
      expect(wrongSeed.json<{ error: string }>().error).toContain('Reload the scoring page');
      expect(db.prepare('SELECT count(*) AS n FROM score WHERE output_id = ?').get(id)).toEqual({
        n: 0,
      });
      const render = await app.inject({ url: scoringRenderUrlPath(handle, 'seed-two') });
      expect(render.statusCode).toBe(404);
      expect(render.body).not.toContain(id);
    });

    it('refuses an output id as handle, a missing seed and a missing state-change header', async () => {
      const id = outputs['owl-at-dusk']![0]!;
      db.prepare('DELETE FROM score WHERE output_id = ?').run(id); // scored by an earlier test
      const handle = handles.handleFor('s', id);
      const body = { ...blindBody('s'), criteria: { ...animated.criteria, motion: 'n/a' } };
      expect((await putBlind(id, body)).statusCode).toBe(404);
      const noSeed = { rubricVersion: 1, criteria: body.criteria, comment: null };
      expect((await putBlind(handle, noSeed)).statusCode).toBe(400);
      expect((await putBlind(handle, { ...body, blind: false })).statusCode).toBe(400);
      expect((await putBlind(handle, body, {})).statusCode).toBe(403);
      expect((await app.inject({ url: `/api/scoring/render-url/${handle}` })).statusCode).toBe(404);
      expect(db.prepare('SELECT count(*) AS n FROM score WHERE output_id = ?').get(id)).toEqual({
        n: 0,
      });
    });

    it('mints a render URL with handle and seed, signed under v2, without the output id', async () => {
      const id = outputs['tulip-bloom']![0]!;
      const handle = handles.handleFor('render-seed', id);
      const res = await app.inject({ url: scoringRenderUrlPath(handle, 'render-seed') });
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      const body: unknown = res.json();
      expect(isRenderUrl(body)).toBe(true);
      if (!isRenderUrl(body)) return;
      expect(body.url).not.toContain(id);
      const url = new URL(body.url);
      expect(url.origin).toBe(RENDER_ORIGIN);
      expect(url.pathname).toBe(`/o/${handle}/`);
      expect([...url.searchParams.keys()]).toEqual(['seed', 'exp', 'sig']);
      const exp = url.searchParams.get('exp') ?? undefined;
      const sig = url.searchParams.get('sig') ?? undefined;
      expect(signer.verifyHandle('render-seed', handle, exp, sig)).toEqual({ ok: true });
      // A v2 signature is no v1 signature for the handle read as an output id.
      expect(signer.verify(handle, exp, sig).ok).toBe(false);
    });
  });
});
