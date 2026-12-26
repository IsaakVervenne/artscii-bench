import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Mode } from '@artscii/shared/prompts';
import { RESULTS_PATH, type Results, type ResultsCell } from '@artscii/shared/results';
import { MANUAL_RUNS_PATH, runFlagApiPath, type ManualRunResponse } from '@artscii/shared/runs';
import { humanScorePath, type HumanScoreRequest } from '@artscii/shared/scores';
import { STATE_CHANGE_HEADERS } from '@artscii/shared/security';
import { buildApp } from '../app.ts';
import { openMemoryDatabase, type Db } from '../db/database.ts';
import { runMigrations } from '../db/migrate.ts';
import { importPrompts } from '../prompts/import.ts';
import { composeFromRow, findPromptVersion } from '../runs/prompt-version.ts';
import { createSigner } from '../render/signing.ts';
import { runRoutes } from '../runs/routes.ts';
import { createScoringHandles, deriveHandleKey } from '../scores/handles.ts';
import { importRubrics } from '../scores/import.ts';
import { scoreRoutes } from '../scores/routes.ts';
import { resultsRoutes } from './routes.ts';

const DOC = '<!DOCTYPE html>\n<html><head><title>x</title></head><body>art</body></html>\n';

/** Every applicable animated criterion at `value`, so the overall score is (value - 1) * 25. */
function animatedScore(value: number): HumanScoreRequest {
  return {
    rubricVersion: 1,
    criteria: {
      fidelity: value,
      'glyph-craft': value,
      'visual-appeal': value,
      motion: value,
      interaction: 'n/a',
      conversion: 'n/a',
      technical: value,
      originality: value,
    },
    comment: null,
    blind: true,
  };
}

describe('results API', () => {
  let dataDir: string;
  let db: Db;
  let app: FastifyInstance;

  async function manualRun(model: string, mode: Mode, answer = DOC) {
    const row = findPromptVersion(db, 'tulip-bloom', 1)!;
    const flags = { mode, webAllowed: false, subagentsAllowed: false };
    const res = await app.inject({
      method: 'POST',
      url: MANUAL_RUNS_PATH,
      headers: STATE_CHANGE_HEADERS,
      payload: {
        slug: 'tulip-bloom',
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

  async function doneRun(model: string, mode: Mode = 'one-shot'): Promise<string> {
    const res = await manualRun(model, mode);
    if (res.status !== 'done') throw new Error('setup run failed');
    return res.outputId;
  }

  async function score(outputId: string, value: number) {
    const res = await app.inject({
      method: 'PUT',
      url: humanScorePath(outputId),
      headers: STATE_CHANGE_HEADERS,
      payload: animatedScore(value),
    });
    if (res.statusCode !== 200) throw new Error(`score failed: ${res.body}`);
  }

  async function get(query = ''): Promise<Results> {
    const res = await app.inject({ url: `${RESULTS_PATH}${query}` });
    expect(res.statusCode).toBe(200);
    return res.json<Results>();
  }

  const cellOf = (r: Results, model: string): ResultsCell | undefined => {
    const target = r.targets.find((t) => t.model === model);
    return r.cells.find((c) => c.targetId === target?.id);
  };

  let a1: string, a2: string, b1: string, judgeOutput: string, roundOne: string;

  beforeAll(async () => {
    dataDir = mkdtempSync(path.join(os.tmpdir(), 'artscii-results-'));
    db = openMemoryDatabase();
    runMigrations(db);
    importPrompts(db);
    importRubrics(db);
    app = buildApp();
    runRoutes(app, { db, dataDir, maxOutputBytes: 64 * 1024 });
    // Fixed filler key: the results tests never mint a render URL, but scoreRoutes needs the handle setup.
    const key = Buffer.alloc(32, 7);
    scoreRoutes(app, {
      db,
      handles: createScoringHandles(db, deriveHandleKey(key)),
      signer: createSigner(key, 600),
      renderOrigin: 'http://127.0.0.1:8788',
    });
    resultsRoutes(app, { db });

    a1 = await doneRun('model-a');
    a2 = await doneRun('model-a');
    b1 = await doneRun('model-b');
    await doneRun('model-c'); // never scored
    await doneRun('model-d', 'agentic');
    const failed = await manualRun('model-e', 'one-shot', 'no html here');
    if (failed.status !== 'failed') throw new Error('setup run should fail');
    judgeOutput = await doneRun('model-f');
    const flaggedOutput = await doneRun('model-a');

    await score(a1, 5); // 100
    await score(a2, 3); // 50
    await score(b1, 2); // 25
    await score(judgeOutput, 1);
    await score(flaggedOutput, 1);
    const flaggedRun = db
      .prepare<[string], { run_id: string }>('SELECT run_id FROM output WHERE id = ?')
      .get(flaggedOutput)!.run_id;
    const flag = await app.inject({
      method: 'POST',
      url: runFlagApiPath(flaggedRun),
      headers: STATE_CHANGE_HEADERS,
      payload: { flagged: true, reason: 'pasted twice' },
    });
    if (flag.statusCode !== 200) throw new Error(`flag failed: ${flag.body}`);

    // No API makes these yet: a judge run's output, and a round-1 output (a loop round, P4).
    db.prepare(
      `UPDATE run SET purpose = 'judge' WHERE id = (SELECT run_id FROM output WHERE id = ?)`,
    ).run(judgeOutput);
    roundOne = ulid();
    db.prepare(
      `INSERT INTO output (id, run_id, turn_id, parent_output_id, round, source, extraction, sha256, bytes,
                           path, created_at)
       SELECT ?, run_id, turn_id, id, 1, 'loop', 'fenced', sha256, bytes, ?, created_at
       FROM output WHERE id = ?`,
    ).run(roundOne, `outputs/round-one/${roundOne}/index.html`, b1);
  });

  afterAll(async () => {
    await app.close();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('defaults to one-shot, round 0 and the latest rubric', async () => {
    const r = await get();
    expect(r).toMatchObject({ mode: 'one-shot', round: 0, rubricVersion: 1, rounds: [0, 1] });
    expect(r.prompts.map((p) => p.label)).toEqual(['tulip-bloom@v1']);
  });

  it('gives the human mean and n per prompt version and target', async () => {
    const r = await get();
    expect(cellOf(r, 'model-a')).toMatchObject({ prompt: 'tulip-bloom@v1', mean: 75, n: 2 });
    expect(cellOf(r, 'model-a')!.outputs.map((o) => o.id)).toEqual([a1, a2]);
    expect(cellOf(r, 'model-b')).toMatchObject({ mean: 25, n: 1 });
    expect(cellOf(r, 'model-b')!.outputs.map((o) => o.id)).toEqual([b1]);
  });

  it('keeps unscored outputs in their cell with n = 0 and no mean', async () => {
    const c = cellOf(await get(), 'model-c')!;
    expect(c).toMatchObject({ mean: null, n: 0 });
    expect(c.outputs).toHaveLength(1);
    expect(c.outputs[0]!.overall).toBeNull();
  });

  it('leaves out failed, flagged and judge runs and other modes, but keeps their targets for stable colours', async () => {
    const r = await get();
    expect(cellOf(r, 'model-d')).toBeUndefined();
    expect(cellOf(r, 'model-f')).toBeUndefined();
    expect(r.targets.map((t) => t.model)).toEqual(['model-a', 'model-b', 'model-c', 'model-d']);
    expect(r.cells.flatMap((c) => c.outputs.map((o) => o.id))).not.toContain(judgeOutput);
  });

  it('filters by mode and round', async () => {
    const agentic = await get('?mode=agentic');
    expect(agentic.rounds).toEqual([0]);
    expect(agentic.cells).toHaveLength(1);
    expect(cellOf(agentic, 'model-d')).toMatchObject({ n: 0 });

    const one = await get('?mode=one-shot&round=1');
    expect(one.cells).toHaveLength(1);
    expect(cellOf(one, 'model-b')!.outputs.map((o) => o.id)).toEqual([roundOne]);

    expect((await get('?round=7')).cells).toEqual([]);
  });

  it('refuses a bad filter and a rubric that is not released', async () => {
    for (const q of ['?mode=both', '?round=-1', '?round=x', '?extra=1']) {
      const res = await app.inject({ url: `${RESULTS_PATH}${q}` });
      expect(res.statusCode, q).toBe(400);
      expect(res.json<{ error: string }>().error).toContain('Results take');
    }
    const missing = await app.inject({ url: `${RESULTS_PATH}?rubric=9` });
    expect(missing.statusCode).toBe(404);
    expect(missing.json<{ error: string }>().error).toContain('No released rubric v9');
    expect((await get('?rubric=1')).rubricVersion).toBe(1);
  });

  // Last, because it releases a second rubric and so changes the default for any test after it.
  it('never pools scores of two rubric versions, and defaults to the latest', async () => {
    const v2 = ulid();
    db.prepare(
      `INSERT INTO rubric (id, version, title, criteria_json, source, sha256, released_at, imported_at)
       SELECT ?, 2, title, criteria_json, source, sha256, released_at, imported_at FROM rubric WHERE version = 1`,
    ).run(v2);
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO score (id, output_id, judge_id, rubric_id, criteria_json, overall, blind, created_at, updated_at)
       VALUES (?, ?, 'human', ?, '{}', 0, 1, ?, ?)`,
    ).run(ulid(), a1, v2, now, now);

    const latest = await get();
    expect(latest.rubricVersion).toBe(2);
    expect(cellOf(latest, 'model-a')).toMatchObject({ mean: 0, n: 1 });
    expect(cellOf(latest, 'model-b')).toMatchObject({ mean: null, n: 0 });
    expect(cellOf(await get('?rubric=1'), 'model-a')).toMatchObject({ mean: 75, n: 2 });
  });
});
