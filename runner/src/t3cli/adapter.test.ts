import { existsSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TurnScript } from '../../test/fake-t3-state.ts';
import { harness, type Harness } from '../../test/harness.ts';
import { addRun, buildStateDb, fixtureRunId } from '../../test/statedb-fixture.ts';
import { createStateDbReader } from '../statedb/reader.ts';
import { T3NotReadyError } from './errors.ts';
import { runFolder, archiveFolder, stateFile } from './runner-root.ts';

const DOC = '<!DOCTYPE html>\n<html><body>tulip</body></html>\n';

// Every test spawns the fake `t3` CLI as a real Node process, a few hundred ms each on Windows.
describe('T3CliAdapter against the fake t3 CLI', { timeout: 30_000 }, () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });
  afterEach(() => h.cleanup());

  /** Polls status until the turn is no longer running, at most `max` times. */
  async function settle(
    adapter: ReturnType<Harness['adapter']>,
    handle: Parameters<typeof adapter.status>[0],
    max = 10,
  ) {
    for (let i = 0; i < max; i++) {
      const s = await adapter.status(handle);
      if (s.state !== 'running') return s;
      h.clock.advance(15_000);
    }
    throw new Error('the turn never ended');
  }

  it('health registers the runner home once and reports the CLI version', async () => {
    const adapter = h.adapter();
    const first = await adapter.health('notebook');
    const second = await adapter.health('notebook');
    expect(first).toMatchObject({
      ok: true,
      t3Version: 't3 v0.1.13-nightly.20261125.5258',
      problem: null,
    });
    expect(second.ok).toBe(true);
    const adds = h.state().calls.filter((c) => c.args[0] === 'project' && c.args[1] === 'add');
    expect(adds).toHaveLength(1);
    expect(adds[0]!.args.at(-1)).toBe(h.root.home);
  });

  it('health is not ok when T3 is closed or does not answer in time', async () => {
    h.state((s) => (s.down = true));
    const down = await h.adapter().health('notebook');
    expect(down.ok).toBe(false);
    expect(down.problem).toMatch(/No running T3 Code server/);

    h.state((s) => {
      s.down = false;
      s.hang = true;
    });
    const hung = await h.adapter({ healthTimeoutMs: 1500 }).health('notebook');
    expect(hung.ok).toBe(false);
    expect(hung.problem).toMatch(/did not answer within/);
  });

  it('finds nothing, then starts in a project of its own with flags before the positionals', async () => {
    const adapter = h.adapter();
    const job = h.job();
    expect(await adapter.find(job)).toBeNull();
    const handle = await adapter.start(job);

    expect(handle.threadId).toMatch(/^mcp:/);
    expect(handle.threadLink).toContain(encodeURIComponent(handle.threadId!));
    expect(handle.turn).toMatchObject({
      ordinal: 0,
      t3RunId: expect.stringContaining(':ordinal:1'),
    });

    const folder = runFolder(h.root, job.runId);
    expect(path.basename(folder)).toBe(job.runId);
    const s = h.state();
    expect(s.projects.map((p) => p.path)).toContain(folder);
    const start = s.calls.find((c) => c.args[1] === 'start')!;
    expect(start.args).toEqual([
      'thread',
      'start',
      '--provider',
      'claudeAgent_claude_3',
      '--model',
      'claude-haiku-5-5',
      '--option',
      'effort=low',
      '--title',
      `ArtSCII ${job.runId} tulip-bloom@v1`,
      '--json',
      folder,
      '-',
    ]);
    expect(start.stdin).toBe(job.message);
  });

  it('finds a started thread by its title when the job holds no thread id', async () => {
    const adapter = h.adapter();
    const started = await adapter.start(h.job());
    // A fresh adapter, as after a runner restart that lost the in-memory state but kept the folder.
    const found = await h.adapter().find(h.job());
    expect(found?.threadId).toBe(started.threadId);
    expect(h.state().calls.filter((c) => c.args[1] === 'start')).toHaveLength(1);
  });

  it('polls until activeRunId is null, collects index.html and copies it to the archive', async () => {
    h.state(
      (s) =>
        (s.nextScript = {
          runningPolls: 2,
          files: { 'index.html': DOC },
          reply: 'Wrote index.html.',
        }),
    );
    const adapter = h.adapter();
    const handle = await adapter.start(h.job());
    expect((await adapter.status(handle)).state).toBe('running');
    const end = await settle(adapter, handle);
    expect(end).toEqual({ state: 'done', t3Status: 'completed', error: null });

    const collected = await adapter.collect(handle, handle.turn);
    expect(collected).toMatchObject({
      ok: true,
      html: DOC,
      extraction: 'file',
      reportedModel: 'claude-haiku-5-5',
    });
    const copy = path.join(archiveFolder(h.root, handle.runId, 0), 'index.html');
    expect(readFileSync(copy, 'utf8')).toBe(DOC);
  });

  it('a turn that T3 ended as interrupted fails with what T3 said', async () => {
    h.state((s) => (s.nextScript = { runningPolls: 0, endStatus: 'interrupted' }));
    const adapter = h.adapter();
    const handle = await adapter.start(h.job());
    const end = await settle(adapter, handle);
    expect(end.state).toBe('failed');
    expect(end.error).toMatch(/interrupted/);
  });

  describe('thread gone versus T3 not ready', () => {
    it('returns null only after T3 is healthy and keeps saying the thread is gone', async () => {
      const adapter = h.adapter();
      const found = await adapter.find(
        h.job({ threadId: 'mcp:00000000-0000-4000-8000-000000000000' }),
      );
      expect(found).toBeNull();
      const shows = h.state().calls.filter((c) => c.args[1] === 'show');
      expect(shows).toHaveLength(3); // the first try plus the two backoff tries
      expect(h.state().calls.some((c) => c.args[0] === '--version')).toBe(true);
    });

    it('throws instead of returning null while T3 is closed, so the job is retried', async () => {
      const adapter = h.adapter();
      const handle = await adapter.start(h.job());
      h.state((s) => (s.down = true));
      await expect(adapter.find(h.job({ threadId: handle.threadId }))).rejects.toBeInstanceOf(
        T3NotReadyError,
      );
    });

    it('a thread that is briefly reported gone is found on a later try', async () => {
      const adapter = h.adapter();
      const handle = await adapter.start(h.job());
      h.state((s) => (s.goneShows = 1));
      const found = await adapter.find(h.job({ threadId: handle.threadId }));
      expect(found?.threadId).toBe(handle.threadId);
    });

    it('status keeps the turn running through a short T3 outage, then throws', async () => {
      h.state((s) => (s.nextScript = { runningPolls: 50 }));
      const adapter = h.adapter({ notReadyGraceMs: 60_000 });
      const handle = await adapter.start(h.job());
      h.state((s) => (s.down = true));
      const during = await adapter.status(handle);
      expect(during.state).toBe('running');
      expect(during.error).toMatch(/not answering/);
      h.clock.advance(61_000);
      await expect(adapter.status(handle)).rejects.toBeInstanceOf(T3NotReadyError);
    });
  });

  describe('timeouts and approvals', () => {
    const timeouts = { agenticMs: 60_000, oneShotMs: 30_000, approvalGraceMs: 20_000 };

    it('interrupts a turn past its timeout through /mcp and marks it abandoned once it stopped', async () => {
      h.state((s) => (s.nextScript = { runningPolls: 100 }));
      const adapter = h.adapter({ timeouts });
      const handle = await adapter.start(h.job());
      h.clock.advance(61_000);
      const first = await adapter.status(handle);
      // Interrupted, but not reported as ended until T3 clears activeRunId.
      expect(first.state).toBe('running');
      expect(h.mcp.calls).toEqual([{ tool: 'interrupt', threadId: handle.threadId }]);
      const end = await adapter.status(handle);
      expect(end.state).toBe('failed');
      expect(end.error).toMatch(/^abandoned: no answer within 1 min/);
      expect(adapter.turnEnd(handle.runId, 0).end).toBe('abandoned');
    });

    it('without /mcp a timed-out turn is abandoned at once and says to stop it in T3', async () => {
      h.state((s) => (s.nextScript = { runningPolls: 100 }));
      const adapter = h.adapter({ timeouts, mcp: null });
      const handle = await adapter.start(h.job());
      h.clock.advance(61_000);
      const end = await adapter.status(handle);
      expect(end.state).toBe('failed');
      expect(end.error).toMatch(/stop the thread in the T3 UI/);
    });

    it('fails a turn as needs-approval after the grace, and interrupts it', async () => {
      h.state((s) => (s.nextScript = { runningPolls: 100, pendingRequests: 1 }));
      const adapter = h.adapter({ timeouts });
      const handle = await adapter.start(h.job());
      expect((await adapter.status(handle)).state).toBe('running');
      h.clock.advance(21_000);
      expect((await adapter.status(handle)).state).toBe('running');
      expect(h.mcp.calls.map((c) => c.tool)).toEqual(['interrupt']);
      const end = await adapter.status(handle);
      expect(end.state).toBe('needs-approval');
      expect(adapter.turnEnd(handle.runId, 0).end).toBe('needs-approval');
    });

    it('the approval grace restarts when the pending request clears', async () => {
      h.state((s) => (s.nextScript = { runningPolls: 100, pendingRequests: 1 }));
      const adapter = h.adapter({ timeouts });
      const handle = await adapter.start(h.job());
      await adapter.status(handle);
      h.clock.advance(15_000);
      h.state((s) => (s.threads[0]!.script.pendingRequests = 0));
      await adapter.status(handle);
      h.state((s) => (s.threads[0]!.script.pendingRequests = 1));
      h.clock.advance(15_000);
      expect((await adapter.status(handle)).state).toBe('running');
      expect(h.mcp.calls).toEqual([]);
    });
  });

  describe('a turn that waits on a background task (run 01J00000000000000000000002)', () => {
    const timeouts = { agenticMs: 60_000, oneShotMs: 30_000, approvalGraceMs: 20_000 };
    const DRAFT = '<!DOCTYPE html>\n<html><body>draft</body></html>\n';

    it('keeps polling while T3 waits, and collects once the run T3 started itself has completed', async () => {
      h.state(
        (s) =>
          (s.nextScript = {
            runningPolls: 1,
            files: { 'index.html': DRAFT },
            reply: 'Waiting for the remote screenshot run to finish.',
            waitingPolls: 2,
            continueWith: {
              runningPolls: 1,
              files: { 'index.html': DOC },
              reply: 'The piece is finished.',
            },
          }),
      );
      const adapter = h.adapter({ timeouts });
      const handle = await adapter.start(h.job());
      const seen: (string | null)[] = [];
      let end = await adapter.status(handle);
      for (let i = 0; i < 12 && end.state === 'running'; i++) {
        seen.push(end.t3Status);
        h.clock.advance(5_000);
        end = await adapter.status(handle);
      }
      expect(end).toEqual({ state: 'done', t3Status: 'completed', error: null });
      expect(seen).toContain('waiting');

      expect(await adapter.collect(handle, handle.turn)).toMatchObject({
        ok: true,
        html: DOC,
        extraction: 'file',
      });
      const saved = JSON.parse(readFileSync(stateFile(h.root, handle.runId), 'utf8')) as {
        turns: { continuedRunIds: string[]; end: string | null }[];
      };
      expect(saved.turns[0]).toMatchObject({
        end: null,
        continuedRunIds: [fixtureRunId(handle.threadId!, 2)],
      });
      // T3 continued the turn by itself: the runner sent nothing and interrupted nothing.
      expect(h.state().calls.filter((c) => c.args[1] === 'send')).toEqual([]);
      expect(h.mcp.calls).toEqual([]);
    });

    it('takes the reply of the last run when T3 continues the turn more than once', async () => {
      h.state(
        (s) =>
          (s.nextScript = {
            runningPolls: 0,
            reply: 'Waiting for the screenshots.',
            continueWith: {
              runningPolls: 0,
              reply: 'Re-shooting the loop.',
              continueWith: { runningPolls: 0, reply: `Finished.\n\`\`\`html\n${DOC}\`\`\`` },
            },
          }),
      );
      const adapter = h.adapter();
      const handle = await adapter.start(h.job({ mode: 'one-shot' }));
      expect(await settle(adapter, handle)).toEqual({
        state: 'done',
        t3Status: 'completed',
        error: null,
      });
      expect(await adapter.collect(handle, handle.turn)).toMatchObject({ ok: true, html: DOC });
      const saved = JSON.parse(readFileSync(stateFile(h.root, handle.runId), 'utf8')) as {
        turns: { continuedRunIds: string[] }[];
      };
      expect(saved.turns[0]!.continuedRunIds).toEqual([
        fixtureRunId(handle.threadId!, 2),
        fixtureRunId(handle.threadId!, 3),
      ]);
    });

    it('finds every run of a turn longer than the 10 messages `thread show` lists by default', async () => {
      // Run 1 and eleven runs T3 started itself: 13 messages, so T3's default list would drop the runner's own
      // message and run 1's reply, and the turn would look like run 1 alone.
      let script: TurnScript = { runningPolls: 0, reply: 'Finished.' };
      for (let i = 0; i < 11; i++) {
        script = { runningPolls: 0, reply: `Step ${i}.`, waitingPolls: 0, continueWith: script };
      }
      h.state((s) => (s.nextScript = script));
      const adapter = h.adapter();
      const handle = await adapter.start(h.job());
      expect((await settle(adapter, handle, 40)).state).toBe('done');
      const saved = JSON.parse(readFileSync(stateFile(h.root, handle.runId), 'utf8')) as {
        turns: { continuedRunIds: string[] }[];
      };
      expect(saved.turns[0]!.continuedRunIds).toEqual(
        Array.from({ length: 11 }, (_, i) => fixtureRunId(handle.threadId!, i + 2)),
      );
    });

    it('ends a turn that left a background command running as done at once: T3 does not wait on it', async () => {
      h.state(
        (s) =>
          (s.nextScript = {
            runningPolls: 0,
            files: { 'index.html': DOC },
            leftRunning: [{ kind: 'command', awaited: false }],
          }),
      );
      const adapter = h.adapter({ timeouts });
      const handle = await adapter.start(h.job());
      expect(await adapter.status(handle)).toEqual({
        state: 'done',
        t3Status: 'completed',
        error: null,
      });
      expect(h.mcp.calls).toEqual([]);
    });

    it('abandons a turn still waiting past its timeout, and interrupts it as before', async () => {
      h.state(
        (s) =>
          (s.nextScript = {
            runningPolls: 0,
            waitingPolls: 1000,
            continueWith: { runningPolls: 0 },
          }),
      );
      const adapter = h.adapter({ timeouts });
      const handle = await adapter.start(h.job());
      expect(await adapter.status(handle)).toEqual({
        state: 'running',
        t3Status: 'waiting',
        error: null,
      });
      h.clock.advance(61_000);
      expect((await adapter.status(handle)).state).toBe('running');
      expect(h.mcp.calls).toEqual([{ tool: 'interrupt', threadId: handle.threadId }]);
      const end = await adapter.status(handle);
      expect(end.state).toBe('failed');
      expect(end.error).toMatch(/^abandoned: no answer within 1 min/);
      expect(adapter.turnEnd(handle.runId, 0).end).toBe('abandoned');
    });

    it('without /mcp a turn waiting past its timeout is abandoned at once', async () => {
      h.state(
        (s) =>
          (s.nextScript = {
            runningPolls: 0,
            waitingPolls: 1000,
            continueWith: { runningPolls: 0 },
          }),
      );
      const adapter = h.adapter({ timeouts, mcp: null });
      const handle = await adapter.start(h.job());
      h.clock.advance(61_000);
      const end = await adapter.status(handle);
      expect(end.state).toBe('failed');
      expect(end.error).toMatch(/^abandoned: .*stop the thread in the T3 UI/);
    });
  });

  describe('late watch', () => {
    const timeouts = { agenticMs: 60_000, oneShotMs: 30_000, approvalGraceMs: 20_000 };
    const GRACE = 2 * 60 * 60 * 1000;

    /** A first turn abandoned without /mcp, as on studio on 2026-12-03, with the fake turn still running. */
    async function abandonedWithoutMcp(files: Record<string, string> = { 'index.html': DOC }) {
      h.state((s) => (s.nextScript = { runningPolls: 100, files }));
      const adapter = h.adapter({ timeouts, mcp: null });
      const handle = await adapter.start(h.job());
      h.clock.advance(61_000);
      expect((await adapter.status(handle)).error).toMatch(/^abandoned:/);
      return handle;
    }

    it('takes a state file written without late fields as a candidate and collects its turn', async () => {
      const handle = await abandonedWithoutMcp();
      // The shape of run 01J00000000000000000000001's file on studio: written before the late fields existed.
      const file = stateFile(h.root, handle.runId);
      const old = JSON.parse(readFileSync(file, 'utf8')) as {
        turns: Record<string, unknown>[];
      };
      for (const turn of old.turns) {
        delete turn.late;
        delete turn.lateDoneAt;
      }
      writeFileSync(file, JSON.stringify(old, null, 2));
      h.state((s) => (s.threads[0]!.script.runningPolls = 0));
      // Long after the grace period: a completed turn is still collected.
      h.clock.advance(GRACE * 3);

      const restarted = h.adapter({ timeouts, mcp: null });
      expect(restarted.lateCandidates()).toEqual([handle.runId]);
      const check = await restarted.lateCheck(handle.runId, GRACE);
      expect(check).toMatchObject({ state: 'done', handle: { threadId: handle.threadId } });
      if (check.state !== 'done') throw new Error('not done');
      expect(await restarted.collect(check.handle, check.handle.turn)).toMatchObject({
        ok: true,
        html: DOC,
      });
      restarted.settleLate(handle.runId, 'collected', null);
      expect(restarted.lateCandidates()).toEqual([]);
      // Only `thread show` after the start: nothing sent to, started on or unarchived for the late watch.
      const writes = h
        .state()
        .calls.filter(
          (c) => c.args[0] === 'thread' && ['start', 'send', 'unarchive'].includes(c.args[1]!),
        );
      expect(writes.map((c) => c.args[1])).toEqual(['start']);
      expect(h.mcp.calls).toEqual([]);
    });

    describe('a later message on the thread (run 01J00000000000000000000001)', () => {
      const OWN_DONE = '2026-11-27T10:02:00.000Z';
      const LATER_START = '2026-11-27T14:00:00.000Z';

      /**
       * The abandoned turn completes in T3 and writes index.html; hours later someone sends another message on the
       * thread in the T3 UI. The fake's thread gets T3 run 2, the state DB both runs, and the run folder the given
       * modification time (the fake CLI writes files on the real clock, so the test sets it).
       */
      async function laterMessage(
        o: {
          active?: boolean;
          ownStatus?: string;
          laterStart?: string;
          rewrite?: string;
          folderAt?: string;
          stateDb?: 'fixture' | 'missing';
        } = {},
      ) {
        const handle = await abandonedWithoutMcp();
        h.state((s) => (s.threads[0]!.script.runningPolls = 0));
        await h.cli.showThread(handle.threadId!);
        const later = fixtureRunId(handle.threadId!, 2);
        h.state((s) => {
          Object.assign(s.threads[0]!.thread, {
            runCount: 2,
            latestRunId: later,
            activeRunId: o.active ? later : null,
            status: o.active ? 'running' : 'completed',
          });
          s.threads[0]!.script = { runningPolls: 1000, files: {} };
          // As T3 lists a message sent in its UI: a `user` message with the run it started.
          s.threads[0]!.messages.push({
            role: 'user',
            runId: later,
            text: 'open the finished page for me',
          });
        });

        const dbFile = path.join(h.dir, 'statev2.sqlite');
        if (o.stateDb !== 'missing') {
          const db = buildStateDb(dbFile);
          addRun(db, {
            threadId: handle.threadId!,
            ordinal: 1,
            status: o.ownStatus ?? 'completed',
            requestedAt: '2026-11-27T10:00:00.100Z',
            startedAt: '2026-11-27T10:00:00.250Z',
            completedAt: OWN_DONE,
          });
          const start = o.laterStart ?? LATER_START;
          addRun(db, {
            threadId: handle.threadId!,
            ordinal: 2,
            status: o.active ? 'running' : 'completed',
            requestedAt: start,
            startedAt: start,
            completedAt: o.active ? null : new Date(Date.parse(start) + 30_000).toISOString(),
          });
          db.close();
        }

        const folder = runFolder(h.root, handle.runId);
        if (o.rewrite) writeFileSync(path.join(folder, 'index.html'), o.rewrite);
        const at = new Date(o.folderAt ?? '2026-11-27T10:01:50.000Z');
        utimesSync(path.join(folder, 'index.html'), at, at);
        utimesSync(folder, at, at);
        const adapter = h.adapter({
          timeouts,
          mcp: null,
          stateDb: createStateDbReader({ file: dbFile }),
        });
        return { handle, adapter };
      }

      it('collects the answer when the later turn started after it and left the run folder alone', async () => {
        const { handle, adapter } = await laterMessage();
        const check = await adapter.lateCheck(handle.runId, GRACE);
        expect(check).toMatchObject({ state: 'done', handle: { runId: handle.runId } });
        if (check.state !== 'done') throw new Error('not done');
        expect(check.note).toMatch(
          /^Another message was sent on this run's thread in T3 after this turn finished \(its turn started at 2026-11-27T14:00:00\.000Z\); the run folder had not changed since/,
        );
        // This turn's own end, from the state DB, not the later turn's.
        expect(adapter.turnMetrics(handle.runId, 0).settledAt).toBe(OWN_DONE);
        expect(await adapter.collect(check.handle, check.handle.turn)).toMatchObject({
          ok: true,
          html: DOC,
        });
      });

      it('collects a file written within the slack after the later turn started', async () => {
        const { handle, adapter } = await laterMessage({ folderAt: '2026-11-27T14:00:01.500Z' });
        expect(await adapter.lateCheck(handle.runId, GRACE)).toMatchObject({ state: 'done' });
      });

      it('leaves the run alone when the later turn rewrote index.html', async () => {
        const { handle, adapter } = await laterMessage({
          rewrite: '<!DOCTYPE html>\n<html><body>rendered copy</body></html>\n',
          folderAt: '2026-11-27T14:00:20.000Z',
        });
        expect(await adapter.lateCheck(handle.runId, GRACE)).toEqual({
          state: 'settled',
          outcome: 'ended',
          detail:
            'another turn ran on the thread in T3 after the runner abandoned this one; the run folder changed ' +
            'at 2026-11-27T14:00:20.000Z, after the later turn started at 2026-11-27T14:00:00.000Z',
        });
        expect(adapter.lateCandidates()).toEqual([]);
      });

      it('leaves the run alone when T3 state DB is missing', async () => {
        const { handle, adapter } = await laterMessage({ stateDb: 'missing' });
        const check = await adapter.lateCheck(handle.runId, GRACE);
        expect(check).toMatchObject({ state: 'settled', outcome: 'ended' });
        if (check.state !== 'settled') throw new Error('not settled');
        expect(check.detail).toMatch(
          /; T3's state DB could not tell when it ran \(T3's state DB .* does not exist/,
        );
        expect(adapter.lateCandidates()).toEqual([]);
      });

      it('leaves the run alone when the later turn started before this one completed', async () => {
        const { handle, adapter } = await laterMessage({ laterStart: '2026-11-27T10:01:00.000Z' });
        expect(await adapter.lateCheck(handle.runId, GRACE)).toMatchObject({
          state: 'settled',
          outcome: 'ended',
          detail: expect.stringMatching(
            /a later turn started at 2026-11-27T10:01:00\.000Z, before this one/,
          ),
        });
      });

      it('leaves the run alone when T3 did not complete this turn', async () => {
        const { handle, adapter } = await laterMessage({ ownStatus: 'interrupted' });
        expect(await adapter.lateCheck(handle.runId, GRACE)).toMatchObject({
          state: 'settled',
          outcome: 'ended',
          detail: expect.stringMatching(/; T3 ended this turn as interrupted$/),
        });
      });

      it('waits while the later turn runs, past the grace too, and decides once it has ended', async () => {
        const { handle, adapter } = await laterMessage({ active: true });
        h.clock.advance(GRACE * 2);
        expect(await adapter.lateCheck(handle.runId, GRACE)).toEqual({ state: 'running' });
        expect(adapter.lateCandidates()).toEqual([handle.runId]);
        h.state((s) =>
          Object.assign(s.threads[0]!.thread, { activeRunId: null, status: 'completed' }),
        );
        expect(await adapter.lateCheck(handle.runId, GRACE)).toMatchObject({ state: 'done' });
      });
    });

    describe('a turn abandoned while T3 waited on a background task', () => {
      async function abandonedWhileWaiting() {
        h.state(
          (s) =>
            (s.nextScript = {
              runningPolls: 0,
              files: { 'index.html': '<!DOCTYPE html>\n<html><body>draft</body></html>\n' },
              waitingPolls: 1000,
              continueWith: { runningPolls: 0, files: { 'index.html': DOC }, reply: 'Finished.' },
            }),
        );
        const adapter = h.adapter({ timeouts, mcp: null });
        const handle = await adapter.start(h.job());
        h.clock.advance(61_000);
        expect((await adapter.status(handle)).error).toMatch(/^abandoned:/);
        return { handle, adapter };
      }

      it('waits while T3 waits, then collects the run T3 continued it with, not taking it for a later message', async () => {
        const { handle, adapter } = await abandonedWhileWaiting();
        expect(adapter.lateCandidates()).toEqual([handle.runId]);
        expect(await adapter.lateCheck(handle.runId, GRACE)).toEqual({ state: 'running' });
        h.state((s) => (s.threads[0]!.script.waitingPolls = 0));
        // This look finds the run T3 started itself active: the turn's own, so still running.
        expect(await adapter.lateCheck(handle.runId, GRACE)).toEqual({ state: 'running' });
        // Without a state DB a later message would leave the run alone; a run T3 started itself does not.
        const check = await adapter.lateCheck(handle.runId, GRACE);
        expect(check).toMatchObject({ state: 'done', note: null });
        if (check.state !== 'done') throw new Error('not done');
        expect(await adapter.collect(check.handle, check.handle.turn)).toMatchObject({
          ok: true,
          html: DOC,
        });
        const saved = JSON.parse(readFileSync(stateFile(h.root, handle.runId), 'utf8')) as {
          turns: { continuedRunIds: string[] }[];
        };
        expect(saved.turns[0]!.continuedRunIds).toEqual([fixtureRunId(handle.threadId!, 2)]);
      });

      it('settles it as expired when T3 still waits past the grace', async () => {
        const { handle, adapter } = await abandonedWhileWaiting();
        h.clock.advance(GRACE);
        expect(await adapter.lateCheck(handle.runId, GRACE)).toMatchObject({
          state: 'settled',
          outcome: 'expired',
        });
        expect(adapter.lateCandidates()).toEqual([]);
      });
    });

    it('settles a turn the runner interrupted through /mcp as ended, without collecting it', async () => {
      h.state((s) => (s.nextScript = { runningPolls: 100, files: { 'index.html': DOC } }));
      const adapter = h.adapter({ timeouts });
      const handle = await adapter.start(h.job());
      h.clock.advance(61_000);
      await adapter.status(handle);
      expect((await adapter.status(handle)).error).toMatch(/^abandoned:/);
      expect(adapter.lateCandidates()).toEqual([handle.runId]);
      expect(await adapter.lateCheck(handle.runId, GRACE)).toMatchObject({
        state: 'settled',
        outcome: 'ended',
        detail: 'T3 ended the turn as interrupted',
      });
      expect(adapter.lateCandidates()).toEqual([]);
    });
  });

  describe('archive', () => {
    it('archives through /mcp', async () => {
      const adapter = h.adapter();
      const handle = await adapter.start(h.job());
      expect(await adapter.archive(handle)).toEqual({ state: 'archived', detail: null });
      expect(h.mcp.calls).toEqual([{ tool: 'archive', threadId: handle.threadId }]);
    });

    it('settles when archiving fails, and reports pending when both fail', async () => {
      const adapter = h.adapter();
      const handle = await adapter.start(h.job());
      h.mcp.failing.add('archive');
      expect((await adapter.archive(handle)).state).toBe('settled');
      h.mcp.failing.add('settle');
      const both = await adapter.archive(handle);
      expect(both.state).toBe('pending');
      expect(both.detail).toMatch(/archive refused.*settle refused/);
    });

    it('records archive pending without /mcp', async () => {
      const adapter = h.adapter({ mcp: null });
      const handle = await adapter.start(h.job());
      const result = await adapter.archive(handle);
      expect(result.state).toBe('pending');
      expect(result.detail).toMatch(/no \/mcp sign-in/);
    });
  });

  describe('retryArchive', () => {
    /** A started thread whose turn has ended, as a run left archive pending has. */
    async function endedThread(adapter: ReturnType<Harness['adapter']>) {
      h.state(
        (s) => (s.nextScript = { runningPolls: 0, files: { 'index.html': '<html></html>' } }),
      );
      const handle = await adapter.start(h.job());
      await settle(adapter, handle);
      return handle.threadId!;
    }
    const starts = () => h.state().calls.filter((c) => c.args[1] === 'start').length;
    const sends = () => h.state().calls.filter((c) => c.args[1] === 'send').length;

    it('archives an ended thread through /mcp and starts or sends nothing', async () => {
      const adapter = h.adapter();
      const threadId = await endedThread(adapter);
      expect(await adapter.retryArchive(threadId)).toEqual({ state: 'archived', detail: null });
      expect(h.mcp.calls).toEqual([{ tool: 'archive', threadId }]);
      expect(h.state().threads[0]!.thread.archived).toBe(true);
      expect([starts(), sends()]).toEqual([1, 0]);
    });

    it('settles a thread T3 keeps reporting as gone, without calling /mcp', async () => {
      const adapter = h.adapter();
      const result = await adapter.retryArchive('mcp:not-there');
      expect(result.state).toBe('settled');
      expect(result.detail).toMatch(/reports thread mcp:not-there as gone/);
      expect(h.mcp.calls).toEqual([]);
    });

    it('keeps a thread pending while T3 is closed, instead of calling it gone', async () => {
      const adapter = h.adapter();
      const threadId = await endedThread(adapter);
      h.state((s) => (s.down = true));
      const result = await adapter.retryArchive(threadId);
      expect(result.state).toBe('pending');
      expect(result.detail).toMatch(/next pass tries again/);
      expect(h.mcp.calls).toEqual([]);
    });

    it('takes an already archived thread as archived, and leaves a running one pending', async () => {
      const adapter = h.adapter();
      const threadId = await endedThread(adapter);
      h.state((s) => (s.threads[0]!.thread.archived = true));
      expect(await adapter.retryArchive(threadId)).toEqual({ state: 'archived', detail: null });
      h.state((s) => {
        const t = s.threads[0]!;
        Object.assign(t.thread, { archived: false, activeRunId: 'run:by-hand' });
        t.script = { runningPolls: 5 };
      });
      const running = await adapter.retryArchive(threadId);
      expect(running.state).toBe('pending');
      expect(running.detail).toMatch(/a turn is running/);
      expect(h.mcp.calls).toEqual([]);
    });

    it('reports pending with both reasons when archive and settle fail', async () => {
      const adapter = h.adapter();
      const threadId = await endedThread(adapter);
      h.mcp.failing.add('archive');
      h.mcp.failing.add('settle');
      const result = await adapter.retryArchive(threadId);
      expect(result.state).toBe('pending');
      expect(result.detail).toMatch(/archive refused.*settle refused/);
    });

    it('does nothing without /mcp', async () => {
      const adapter = h.adapter({ mcp: null });
      expect(adapter.canOrganize).toBe(false);
      expect((await adapter.retryArchive('mcp:x')).detail).toMatch(/no \/mcp sign-in/);
      expect(h.state().calls).toEqual([]);
    });
  });

  it('a follow-up unarchives first and does not take the unchanged staged file as its answer', async () => {
    const adapter = h.adapter();
    const handle = await adapter.start(h.job());
    await settle(adapter, handle);
    await adapter.archive(handle);
    expect((await adapter.collect(handle, handle.turn)).ok).toBe(true);

    h.state((s) => (s.nextScript = { runningPolls: 0, reply: 'No file this time.' }));
    const turn = await adapter.followUp(handle, 'Make it pink.');
    expect(turn.ordinal).toBe(1);
    expect(h.mcp.calls.map((c) => c.tool)).toEqual(['archive', 'unarchive']);
    const next = { ...handle, turn };
    await settle(adapter, next);
    const collected = await adapter.collect(next, turn);
    expect(collected).toMatchObject({ ok: false, error: 'no-html' });
  });

  it('without /mcp a follow-up on an archived thread says to unarchive it in T3, and sends nothing', async () => {
    const adapter = h.adapter({ mcp: null });
    const handle = await adapter.start(h.job());
    await settle(adapter, handle);
    // Archived by hand in the T3 UI.
    h.state((s) => (s.threads[0]!.thread.archived = true));
    await expect(adapter.followUp(handle, 'Make it pink.')).rejects.toThrow(
      /is archived.*Unarchive it in T3/,
    );
    expect(h.state().calls.filter((c) => c.args[1] === 'send')).toHaveLength(0);
  });

  it('collects the fenced block of a one-shot reply, ignoring files', async () => {
    h.state(
      (s) =>
        (s.nextScript = {
          runningPolls: 0,
          reply: `Here:\n\`\`\`html\n${DOC}\`\`\`\n`,
          files: { 'x.html': DOC },
        }),
    );
    const adapter = h.adapter();
    const handle = await adapter.start(h.job({ mode: 'one-shot' }));
    await settle(adapter, handle);
    expect(await adapter.collect(handle, handle.turn)).toMatchObject({
      ok: true,
      extraction: 'fenced',
      html: DOC,
    });
  });

  it('keeps state across adapter instances, so a restarted runner resumes the turn', async () => {
    h.state((s) => (s.nextScript = { runningPolls: 100 }));
    const timeouts = { agenticMs: 60_000, oneShotMs: 30_000, approvalGraceMs: 20_000 };
    const handle = await h.adapter({ timeouts }).start(h.job());
    h.clock.advance(61_000);
    // A new adapter reads the request time from the state file, so the timeout still applies.
    const resumed = h.adapter({ timeouts, mcp: null });
    const again = (await resumed.find(h.job({ threadId: handle.threadId })))!;
    expect(again.turn.requestedAt).toBe(handle.turn.requestedAt);
    expect((await resumed.status(again)).state).toBe('failed');
  });

  it('refuses a host it does not drive', async () => {
    await expect(h.adapter().capabilities('studio')).rejects.toThrow(/drives host "notebook"/);
    await expect(h.adapter().start(h.job({ hostId: 'studio' }))).rejects.toThrow(/drives host/);
    expect(existsSync(runFolder(h.root, h.job().runId))).toBe(false);
  });
});
