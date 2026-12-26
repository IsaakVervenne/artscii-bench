import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { harness, type Harness } from '../../test/harness.ts';
import { addRun, buildStateDb, TURN_USAGE } from '../../test/statedb-fixture.ts';
import { createStateDbReader } from '../statedb/reader.ts';
import type { T3CliAdapter } from './adapter.ts';
import { stateFile } from './runner-root.ts';

/** A Claude cache with usage windows, so the account's limits can be read before and after a turn. */
function writeCache(h: Harness, fiveHour: number, week: number): void {
  writeFileSync(
    path.join(h.t3Home, 'caches', 'claudeAgent_claude_3.json'),
    JSON.stringify({
      displayName: 'Claude-3',
      driver: 'claudeAgent',
      enabled: true,
      installed: true,
      status: 'ready',
      auth: { status: 'authenticated', type: 'pro', email: 'someone@example.test' },
      models: [],
      usageLimits: {
        checkedAt: h.clock.now().toISOString(),
        windows: [
          { id: 'five_hour', usedPercent: fiveHour, resetsAt: '2026-11-27T14:00:00.000Z' },
          { id: 'seven_day', usedPercent: week, resetsAt: '2026-12-03T04:00:00.000Z' },
        ],
      },
    }),
  );
}

// Every test spawns the fake `t3` CLI as a real Node process, a few hundred ms each on Windows.
describe('turn metrics from the T3CliAdapter', { timeout: 30_000 }, () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
    // `start` reads the thread once for its link, so with two running polls the turn settles on the second poll.
    h.state((s) => (s.nextScript = { ...s.nextScript, runningPolls: 2 }));
  });
  afterEach(() => h.cleanup());

  async function settle(adapter: T3CliAdapter, handle: Parameters<T3CliAdapter['status']>[0]) {
    for (let i = 0; i < 10; i++) {
      const s = await adapter.status(handle);
      if (s.state !== 'running') return s;
      h.clock.advance(15_000);
    }
    throw new Error('the turn never ended');
  }

  describe('a turn T3 continued after a background task', () => {
    async function continuedTurn(runsInDb: number) {
      h.state(
        (s) =>
          (s.nextScript = {
            runningPolls: 1,
            waitingPolls: 0,
            continueWith: { runningPolls: 0, reply: 'Finished.' },
          }),
      );
      const dbFile = path.join(h.dir, 'statev2.sqlite');
      const db = buildStateDb(dbFile);
      const adapter = h.adapter({ stateDb: createStateDbReader({ file: dbFile }) });
      const handle = await adapter.start(h.job());
      addRun(db, {
        threadId: handle.threadId!,
        ordinal: 1,
        items: [{ type: 'dynamic_tool', toolName: 'Write' }],
      });
      if (runsInDb > 1) {
        addRun(db, {
          threadId: handle.threadId!,
          ordinal: 2,
          requestedAt: '2026-11-27T10:00:20.000Z',
          startedAt: '2026-11-27T10:00:20.100Z',
          completedAt: '2026-11-27T10:00:30.000Z',
          items: [{ type: 'command_execution' }],
        });
      }
      db.close();
      expect((await settle(adapter, handle)).state).toBe('done');
      return adapter.turnMetrics(handle.runId, 0);
    }

    it('covers every T3 run of the turn', async () => {
      const m = await continuedTurn(2);
      expect(m.stateDbProblem).toBeNull();
      expect(m.stateDb).toMatchObject({
        status: 'completed',
        requestedAt: '2026-11-27T10:00:00.100Z',
        startedAt: '2026-11-27T10:00:00.250Z',
        completedAt: '2026-11-27T10:00:30.000Z',
        tokens: {
          inputTokens: 2 * TURN_USAGE.inputTokens,
          outputTokens: 2 * TURN_USAGE.outputTokens,
          providerTurns: 2,
        },
        toolCounts: { total: 2, byKind: { dynamic_tool: 1, command_execution: 1 } },
      });
    });

    it('reports no state DB metrics rather than a part of the turn when a run is missing', async () => {
      const m = await continuedTurn(1);
      expect(m.stateDb).toBeNull();
      expect(m.stateDbProblem).toMatch(/has no run .*ordinal:2/);
    });
  });

  it('measures wall time from start to settle and reads limits before and after', async () => {
    writeCache(h, 12, 40);
    const dbFile = path.join(h.dir, 'statev2.sqlite');
    const db = buildStateDb(dbFile);
    const adapter = h.adapter({ stateDb: createStateDbReader({ file: dbFile }) });

    const handle = await adapter.start(h.job());
    addRun(db, { threadId: handle.threadId!, ordinal: 1 });
    db.close();
    writeCache(h, 14, 41);
    expect((await settle(adapter, handle)).state).toBe('done');
    // A later poll does not move the settle time.
    h.clock.advance(60_000);
    await adapter.status(handle);

    const m = adapter.turnMetrics(handle.runId, 0);
    expect(m.wallMs).toBe(15_000);
    expect(m.limitBefore).toMatchObject({
      fiveHour: { usedPercent: 12, resetsAt: '2026-11-27T14:00:00.000Z' },
      week: { usedPercent: 40 },
      unavailable: null,
    });
    expect(m.limitAfter).toMatchObject({
      fiveHour: { usedPercent: 14 },
      week: { usedPercent: 41 },
    });
    expect(m.stateDbProblem).toBeNull();
    expect(m.stateDb).toMatchObject({
      status: 'completed',
      startedAt: '2026-11-27T10:00:00.250Z',
      tokens: { inputTokens: 110004, outputTokens: 432 },
      toolCounts: { total: 3 },
      subagentsUsed: false,
      webUsed: false,
    });
  });

  it('gives wall time and limits without a state DB, and says why the rest is empty', async () => {
    const adapter = h.adapter();
    const handle = await adapter.start(h.job());
    await settle(adapter, handle);
    const m = adapter.turnMetrics(handle.runId, 0);
    expect(m.wallMs).toBe(15_000);
    // The harness cache has no account and no windows.
    expect(m.limitBefore).toBeNull();
    expect(m.stateDb).toBeNull();
    expect(m.stateDbProblem).toMatch(/no state DB reader/);

    const missing = h
      .adapter({ stateDb: createStateDbReader({ file: path.join(h.dir, 'nope.sqlite') }) })
      .turnMetrics(handle.runId, 0);
    expect(missing.stateDbProblem).toMatch(/does not exist/);
    expect(missing.wallMs).toBe(15_000);
  });

  it('reads the same account for a follow-up turn', async () => {
    writeCache(h, 20, 50);
    const adapter = h.adapter();
    const handle = await adapter.start(h.job());
    await settle(adapter, handle);
    writeCache(h, 22, 51);
    h.state((s) => (s.nextScript = { ...s.nextScript, runningPolls: 1 }));
    const turn = await adapter.followUp(handle, 'Make it bloom faster.');
    await settle(adapter, { ...handle, turn });
    const m = adapter.turnMetrics(handle.runId, 1);
    expect(m.limitBefore?.fiveHour?.usedPercent).toBe(22);
    expect(m.wallMs).toBe(15_000);
    expect(adapter.turnMetrics(handle.runId, 0).limitAfter?.fiveHour?.usedPercent).toBe(20);
  });

  it('reads older run state, without limits or settle time', async () => {
    const adapter = h.adapter();
    const handle = await adapter.start(h.job());
    const file = stateFile(h.root, handle.runId);
    writeFileSync(
      file,
      JSON.stringify({
        format: 1,
        runId: handle.runId,
        mode: 'agentic',
        threadId: handle.threadId,
        threadLink: null,
        turns: [
          {
            ordinal: 0,
            t3RunId: handle.turn.t3RunId,
            requestedAt: handle.turn.requestedAt,
            pendingSince: null,
            end: null,
            endReason: null,
            interruptRequestedAt: null,
            before: {},
          },
        ],
      }),
    );
    expect(adapter.turnMetrics(handle.runId, 0)).toMatchObject({
      wallMs: null,
      limitBefore: null,
      hostConfig: null,
    });
    await settle(adapter, handle);
    expect(adapter.turnMetrics(handle.runId, 0).wallMs).toBe(15_000);
  });

  it('records the host config each turn was sent under', async () => {
    const claude = path.join(h.dir, 'home', '.claude');
    mkdirSync(claude, { recursive: true });
    writeFileSync(path.join(claude, 'CLAUDE.md'), 'Use shots.\n');
    const adapter = h.adapter();
    const handle = await adapter.start(h.job());
    await settle(adapter, handle);
    const first = adapter.turnMetrics(handle.runId, 0).hostConfig;
    expect(first).toMatchObject({
      scheme: 'claudeAgent@1',
      entries: [{ kind: 'instructions', name: '~/.claude/CLAUDE.md', files: 1 }],
      truncated: false,
    });

    // The user edits the host notes between the run and its follow-up: the follow-up's turn shows another hash.
    writeFileSync(path.join(claude, 'CLAUDE.md'), 'Do not use shots.\n');
    h.state((s) => (s.nextScript = { ...s.nextScript, runningPolls: 1 }));
    const turn = await adapter.followUp(handle, 'Make it bloom faster.');
    await settle(adapter, { ...handle, turn });
    const second = adapter.turnMetrics(handle.runId, 1).hostConfig;
    expect(second?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(second?.sha256).not.toBe(first?.sha256);
    // The first turn keeps what it was sent under.
    expect(adapter.turnMetrics(handle.runId, 0).hostConfig).toEqual(first);
  });

  it('records no host config for an instance missing from the caches', async () => {
    const adapter = h.adapter();
    const handle = await adapter.start(
      h.job({ target: { providerInstanceId: 'gone', model: 'm', options: {} } }),
    );
    expect(adapter.turnMetrics(handle.runId, 0).hostConfig).toBeNull();
  });

  it('knows nothing of a turn it never ran', () => {
    expect(h.adapter().turnMetrics('01JRUN0000000000000000000Z', 0)).toMatchObject({
      wallMs: null,
      stateDb: null,
      stateDbProblem: expect.stringMatching(/no record/),
    });
  });
});
