// The run list and judge runs: a judge run (purpose 'judge', ADR 0019) has no output and carries the
// judged output's prompt, so the list must say which output it scores, or it reads as a generate run.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RUNS_INCLUDE_FLAGGED_QUERY, RUNS_PATH, type RunSummary } from '@artscii/shared/runs';
import { buildFullApp, makeToken, signIn, type FullApp } from '../auth/test-helpers.ts';
import { createJudgeInputSigner } from '../judges/inputs.ts';
import { createJudgeStore } from '../judges/store.ts';
import { resolvedJudge, seedJudgeable } from '../judges/test-helpers.ts';
import { createBatch } from '../settings/service.ts';

let full: FullApp;
let cookie: string;

// Signed in as the UI, the way the run list asks: the same app and auth guard as src/index.ts.
beforeEach(async () => {
  full = buildFullApp({ host: '0.0.0.0' });
  cookie = await signIn(full.app, makeToken(full.store, { kind: 'ui', label: 'test' }));
});

afterEach(async () => {
  await full.cleanup();
});

function queueJudge(outputId: string) {
  const store = createJudgeStore({
    db: full.db,
    dataDir: full.dataDir,
    queue: full.queue,
    signer: createJudgeInputSigner(),
  });
  return store.queueJudgeRun({
    outputId,
    judge: resolvedJudge(),
    batchId: createBatch(full.db, { note: 'judge test' }).id,
    timeoutMs: 10 * 60_000,
  });
}

const listed = async (query = '') => {
  const res = await full.app.inject({
    method: 'GET',
    url: RUNS_PATH + query,
    headers: { cookie },
  });
  expect(res.statusCode).toBe(200);
  return res.json<RunSummary[]>();
};

describe('GET /api/runs with judge runs', () => {
  it('names the judged output of a judge run and none for a generate run', async () => {
    const judged = seedJudgeable(full.db, full.queue, full.dataDir);
    const { runId } = queueJudge(judged.outputId);

    const runs = await listed();
    expect(runs.find((r) => r.id === runId)).toMatchObject({
      purpose: 'judge',
      promptLabel: 'tulip-bloom@v1',
      outputId: null,
      judgedOutputId: judged.outputId,
      target: { hostId: 'studio', hostKind: 't3' },
    });
    expect(runs.find((r) => r.id === judged.runId)).toMatchObject({
      purpose: 'generate',
      outputId: judged.outputId,
      judgedOutputId: null,
    });
  });

  it('keeps the countedRun rule: a flagged judge run shows only with the flagged runs', async () => {
    const judged = seedJudgeable(full.db, full.queue, full.dataDir);
    const { runId } = queueJudge(judged.outputId);
    full.db
      .prepare("UPDATE run SET flagged_at = ?, flag_reason = 'test' WHERE id = ?")
      .run(new Date().toISOString(), runId);

    expect((await listed()).some((r) => r.id === runId)).toBe(false);
    expect(
      (await listed(`?${RUNS_INCLUDE_FLAGGED_QUERY}`)).find((r) => r.id === runId),
    ).toMatchObject({ judgedOutputId: judged.outputId, flag: { reason: 'test' } });
  });
});
