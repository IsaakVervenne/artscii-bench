import { existsSync, readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { ulid } from 'ulid';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  followUpApiPath,
  manualFollowUpApiPath,
  runHistoryApiPath,
  type FollowUpJobPayload,
  type FollowUpResponse,
  type RunHistory,
} from '@artscii/shared/followups';
import { MANUAL_RUNS_PATH, type ManualRunResponse } from '@artscii/shared/runs';
import { STATE_CHANGE_HEADERS } from '@artscii/shared/security';
import { buildApp } from '../app.ts';
import type { Db } from '../db/database.ts';
import { createJobQueue, type JobQueue } from '../jobs/queue.ts';
import { migratedTestDb } from '../jobs/test-helpers.ts';
import { resolveOutputPath, type OutputMeta } from '../outputs/storage.ts';
import { importPrompts } from '../prompts/import.ts';
import { composeFromRow, findPromptVersion } from '../runs/prompt-version.ts';
import { runRoutes } from '../runs/routes.ts';
import { followUpRoutes } from './routes.ts';

const MAX_BYTES = 64 * 1024;
const DOC = '<!DOCTYPE html>\n<html><body>tulip</body></html>\n';
const PINK = '<!DOCTYPE html>\n<html><body>pink tulip</body></html>\n';

describe('follow-up routes', () => {
  let db: Db;
  let dataDir: string;
  let cleanup: () => void;
  let app: FastifyInstance;
  let queue: JobQueue;

  beforeEach(() => {
    ({ db, dataDir, cleanup } = migratedTestDb('artscii-followups-'));
    importPrompts(db);
    queue = createJobQueue({ db });
    app = buildApp();
    runRoutes(app, { db, dataDir, maxOutputBytes: MAX_BYTES });
    followUpRoutes(app, { db, queue, dataDir, maxOutputBytes: MAX_BYTES });
  });
  afterEach(async () => {
    await app.close();
    cleanup();
  });

  const post = (url: string, payload: unknown) =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...STATE_CHANGE_HEADERS },
      payload: payload as object,
    });

  async function manualRun(): Promise<{ runId: string; outputId: string }> {
    const row = findPromptVersion(db, 'tulip-bloom', 1)!;
    const composed = composeFromRow(row, {
      mode: 'one-shot',
      webAllowed: false,
      subagentsAllowed: false,
    });
    const res = await post(MANUAL_RUNS_PATH, {
      slug: 'tulip-bloom',
      version: 1,
      mode: 'one-shot',
      webAllowed: false,
      subagentsAllowed: false,
      composedSha256: composed.sha256,
      model: 'some chat model',
      family: 'other',
      answer: `\`\`\`html\n${DOC}\`\`\``,
      collectedVia: 'paste',
    });
    const body = res.json<ManualRunResponse>();
    if (body.status !== 'done') throw new Error('manual run failed');
    return { runId: body.runId, outputId: body.outputId };
  }

  /** A finished T3 run with a thread and a round-0 output, as the T3 runner leaves it. */
  function t3Run(
    status = 'done',
    threadId: string | null = 'thread-1',
  ): { runId: string; outputId: string } {
    const at = new Date().toISOString();
    db.prepare(
      `INSERT INTO host (id, name, kind, created_at) VALUES ('notebook', 'notebook', 't3', ?)
       ON CONFLICT DO NOTHING`,
    ).run(at);
    db.prepare(
      `INSERT INTO target (id, host_id, provider_instance_id, harness, model, family, label, created_at)
       VALUES (?, 'notebook', 'claudeAgent_claude_3', 'claudeAgent', 'claude-haiku-5-5', 'claude', 'x', ?)
       ON CONFLICT DO NOTHING`,
    ).run(ulid(), at);
    const targetId = db
      .prepare<[], { id: string }>(`SELECT id FROM target WHERE host_id = 'notebook'`)
      .get()!.id;
    const batchId = ulid();
    db.prepare(`INSERT INTO batch (id, created_at, settings_json) VALUES (?, ?, '{}')`).run(
      batchId,
      at,
    );
    const runId = ulid();
    const pv = findPromptVersion(db, 'tulip-bloom', 1)!;
    db.prepare(
      `INSERT INTO run (id, batch_id, prompt_version_id, target_id, purpose, mode, web_allowed, subagents_allowed,
                        composed_sha256, status, t3_thread_id, created_at)
       VALUES (?, ?, ?, ?, 'generate', 'agentic', 0, 0, ?, ?, ?, ?)`,
    ).run(runId, batchId, pv.id, targetId, 'f'.repeat(64), status, threadId, at);
    const turnId = ulid();
    db.prepare(
      `INSERT INTO turn (id, run_id, ordinal, kind, message_sha256, requested_at, status)
       VALUES (?, ?, 0, 'initial', ?, ?, 'done')`,
    ).run(turnId, runId, 'e'.repeat(64), at);
    const outputId = ulid();
    db.prepare(
      `INSERT INTO output (id, run_id, turn_id, round, source, extraction, sha256, bytes, path, created_at)
       VALUES (?, ?, ?, 0, 'initial', 'file', ?, 10, ?, ?)`,
    ).run(
      outputId,
      runId,
      turnId,
      'd'.repeat(64),
      `outputs/tulip-bloom/v1/${runId}/${outputId}/index.html`,
      at,
    );
    return { runId, outputId };
  }

  const history = async (runId: string) =>
    (await app.inject({ method: 'GET', url: runHistoryApiPath(runId) })).json<RunHistory>();

  it('a manual follow-up stores a followup turn and an output one round up, linked to its parent', async () => {
    const { runId, outputId } = await manualRun();
    const res = await post(manualFollowUpApiPath(outputId), {
      text: '  Make it pink.  ',
      answer: `Here:\n\`\`\`html\n${PINK}\`\`\``,
      collectedVia: 'paste',
    });
    expect(res.statusCode).toBe(201);
    const body = res.json<FollowUpResponse>();
    expect(body).toMatchObject({ status: 'done', runId, ordinal: 1 });
    if (body.status !== 'done') return;

    const turn = db
      .prepare(
        'SELECT kind, status, followup_text, message_sha256 FROM turn WHERE run_id = ? AND ordinal = 1',
      )
      .get(runId);
    expect(turn).toMatchObject({
      kind: 'followup',
      status: 'done',
      followup_text: 'Make it pink.',
    });
    const out = db
      .prepare<[string], { source: string; round: number; parent_output_id: string; path: string }>(
        'SELECT source, round, parent_output_id, path FROM output WHERE id = ?',
      )
      .get(body.outputId)!;
    expect(out).toMatchObject({ source: 'followup', round: 1, parent_output_id: outputId });
    const file = resolveOutputPath(dataDir, out.path)!;
    expect(readFileSync(file, 'utf8')).toBe(PINK);
    const meta = JSON.parse(
      readFileSync(file.replace(/index\.html$/, 'meta.json'), 'utf8'),
    ) as OutputMeta;
    expect(meta.followUp).toEqual({
      parentOutputId: outputId,
      text: 'Make it pink.',
      footerVersion: 1,
    });
    expect(meta.output).toMatchObject({ round: 1, source: 'followup' });

    // The chain continues from the new output, never from the old one again.
    const stale = await post(manualFollowUpApiPath(outputId), {
      text: 'Bluer.',
      answer: PINK,
      collectedVia: 'paste',
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json<{ error: string }>().error).toMatch(/latest output, round 1/);

    const h = await history(runId);
    expect(
      h.turns.map((t) => [t.ordinal, t.kind, t.output?.round, t.output?.parentOutputId]),
    ).toEqual([
      [0, 'initial', 0, null],
      [1, 'followup', 1, outputId],
    ]);
    expect(h.turns[1]!.text).toBe('Make it pink.');
    expect(h.latestOutputId).toBe(body.outputId);
    expect(h.blocked).toBeNull();
  });

  it('a manual answer without HTML is stored as a failed turn, and the parent stays the latest output', async () => {
    const { runId, outputId } = await manualRun();
    const res = await post(manualFollowUpApiPath(outputId), {
      text: 'Make it pink.',
      answer: 'Sorry, I cannot.',
      collectedVia: 'paste',
    });
    expect(res.json<FollowUpResponse>()).toMatchObject({
      status: 'failed',
      error: 'no-html',
      ordinal: 1,
    });
    const h = await history(runId);
    expect(h.turns[1]).toMatchObject({
      kind: 'followup',
      status: 'failed',
      error: 'no-html',
      output: null,
    });
    expect(h.latestOutputId).toBe(outputId);
    expect((await history(runId)).runStatus).toBe('done');
  });

  it('a T3 follow-up is queued as a followup job with the composed message and the next turn', async () => {
    const { runId, outputId } = t3Run();
    const res = await post(followUpApiPath(outputId), { text: 'Make it pink.' });
    expect(res.statusCode).toBe(201);
    const body = res.json<FollowUpResponse>();
    expect(body).toMatchObject({ status: 'queued', runId, ordinal: 1 });
    if (body.status !== 'queued') return;

    const job = db
      .prepare<[string], { kind: string; status: string; payload_json: string }>(
        'SELECT kind, status, payload_json FROM job WHERE id = ?',
      )
      .get(body.jobId)!;
    expect(job).toMatchObject({ kind: 'followup', status: 'queued' });
    const payload = JSON.parse(job.payload_json) as FollowUpJobPayload;
    expect(payload).toMatchObject({
      runId,
      hostId: 'notebook',
      threadId: 'thread-1',
      ordinal: 1,
      parentOutputId: outputId,
      parentRound: 0,
      text: 'Make it pink.',
      footerVersion: 1,
    });
    // The parent goes into the run folder as a file; its source never goes into the message.
    expect(payload.message).toMatch(/^Make it pink\.\n\n---\nindex\.html in your working folder/);

    const h = await history(runId);
    expect(h.followUps).toMatchObject([{ ordinal: 1, status: 'queued', text: 'Make it pink.' }]);
    expect(h.blocked).toMatch(/on its way/);
    const second = await post(followUpApiPath(outputId), { text: 'And bigger.' });
    expect(second.statusCode).toBe(409);
  });

  it('a follow-up that failed before T3 took it keeps its turn number, so the next one takes a new one', async () => {
    const { outputId } = t3Run();
    const first = (
      await post(followUpApiPath(outputId), { text: 'Pink.' })
    ).json<FollowUpResponse>();
    if (first.status !== 'queued') throw new Error('not queued');
    const claimed = queue.claim('w', { kinds: ['followup'] })!;
    queue.fail(claimed.id, 'w', 'refused');
    const second = (
      await post(followUpApiPath(outputId), { text: 'Pink, again.' })
    ).json<FollowUpResponse>();
    expect(second).toMatchObject({ status: 'queued', ordinal: 2 });
  });

  it('refuses what cannot be continued, with what to do instead', async () => {
    const running = t3Run('running');
    expect((await post(followUpApiPath(running.outputId), { text: 'x' })).json()).toMatchObject({
      error: expect.stringMatching(/first turn has not ended/),
    });
    const noThread = t3Run('done', null);
    expect((await post(followUpApiPath(noThread.outputId), { text: 'x' })).statusCode).toBe(409);

    const manual = await manualRun();
    const viaT3 = await post(followUpApiPath(manual.outputId), { text: 'x' });
    expect(viaT3.json<{ error: string }>().error).toMatch(/manual run/);
    const t3 = t3Run();
    const pasted = await post(manualFollowUpApiPath(t3.outputId), {
      text: 'x',
      answer: PINK,
      collectedVia: 'paste',
    });
    expect(pasted.json<{ error: string }>().error).toMatch(/T3 thread/);

    expect((await post(followUpApiPath(t3.outputId), { text: '   ' })).statusCode).toBe(400);
    expect(
      (await post(followUpApiPath('01JNOSUCHOUTPUT0000000000A'), { text: 'x' })).statusCode,
    ).toBe(404);
    expect(existsSync(dataDir)).toBe(true);
  });

  it('needs the state-change header, like every POST', async () => {
    const { outputId } = t3Run();
    const res = await app.inject({
      method: 'POST',
      url: followUpApiPath(outputId),
      payload: { text: 'x' },
    });
    expect(res.statusCode).toBe(403);
    expect(db.prepare(`SELECT count(*) AS n FROM job WHERE kind = 'followup'`).get()).toEqual({
      n: 0,
    });
  });
});
