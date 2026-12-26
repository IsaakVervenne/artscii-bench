import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { harness, type Harness } from '../../test/harness.ts';
import { FollowUpRefusedError, sendFollowUp, STAGED_PARENT_FILE } from './followup.ts';
import { runFolder } from './runner-root.ts';

const PARENT = '<!DOCTYPE html><html><body>round 0 tulip</body></html>\n';
const PINK = '<!DOCTYPE html><html><body>pink tulip</body></html>\n';
const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

// Every call spawns the fake `t3` CLI as a real Node process.
describe('follow-up on a run thread', { timeout: 30_000 }, () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });
  afterEach(() => h.cleanup());

  async function settle(
    adapter: ReturnType<Harness['adapter']>,
    handle: Parameters<typeof adapter.status>[0],
  ) {
    for (let i = 0; i < 10; i++) {
      const s = await adapter.status(handle);
      if (s.state !== 'running') return s;
      h.clock.advance(15_000);
    }
    throw new Error('the turn never ended');
  }

  /** A first turn that ended and was archived, as the runner leaves every run. */
  async function finishedRun(adapter: ReturnType<Harness['adapter']>) {
    h.state((s) => (s.nextScript = { runningPolls: 0, files: { 'index.html': PARENT } }));
    const job = h.job();
    const handle = await adapter.start(job);
    await settle(adapter, handle);
    await adapter.archive(handle);
    // The agent may leave something else in its file after the turn; the parent goes back regardless.
    writeFileSync(path.join(runFolder(h.root, job.runId), 'index.html'), 'scratch', 'utf8');
    return { job, handle };
  }

  const turn = (threadId: string, overrides: Partial<Parameters<typeof sendFollowUp>[1]> = {}) => ({
    runId: h.job().runId,
    threadId,
    ordinal: 1,
    message: 'Make it pink.\n\n---\nfooter\n',
    parentHtml: PARENT,
    parentSha256: sha(PARENT),
    ...overrides,
  });

  it('puts the parent back, unarchives, sends the message on stdin and collects the new file', async () => {
    const adapter = h.adapter();
    const { handle } = await finishedRun(adapter);
    h.state((s) => (s.nextScript = { runningPolls: 1, files: { 'index.html': PINK } }));

    const next = await sendFollowUp(adapter, turn(handle.threadId!));

    expect(next.turn.ordinal).toBe(1);
    const sends = h.state().calls.filter((c) => c.args[1] === 'send');
    expect(sends).toHaveLength(1);
    expect(sends[0]!.args).toEqual(
      expect.arrayContaining(['thread', 'send', '--json', handle.threadId!, '-']),
    );
    expect(sends[0]!.stdin).toBe('Make it pink.\n\n---\nfooter\n');
    expect(h.mcp.calls.map((c) => c.tool)).toEqual(['archive', 'unarchive']);
    // Staged before the send: the folder held the parent when the turn began.
    const state = JSON.parse(
      readFileSync(path.join(h.root.state, `${handle.runId}.json`), 'utf8'),
    ) as { turns: { ordinal: number; before: Record<string, string> }[] };
    expect(state.turns.find((t) => t.ordinal === 1)?.before[STAGED_PARENT_FILE]).toBe(sha(PARENT));

    await settle(adapter, next);
    const collected = await adapter.collect(next, next.turn);
    expect(collected).toMatchObject({ ok: true, html: PINK, extraction: 'file' });
  });

  it('an unchanged staged parent is not taken as the answer', async () => {
    const adapter = h.adapter();
    const { handle } = await finishedRun(adapter);
    h.state((s) => (s.nextScript = { runningPolls: 0, reply: 'I could not change it.' }));
    const next = await sendFollowUp(adapter, turn(handle.threadId!));
    await settle(adapter, next);
    expect(await adapter.collect(next, next.turn)).toMatchObject({ ok: false, error: 'no-html' });
    expect(readFileSync(path.join(runFolder(h.root, handle.runId), 'index.html'), 'utf8')).toBe(
      PARENT,
    );
  });

  it('a re-claimed follow-up resumes its turn and never sends twice', async () => {
    const adapter = h.adapter();
    const { handle } = await finishedRun(adapter);
    const first = await sendFollowUp(adapter, turn(handle.threadId!));
    const again = await sendFollowUp(adapter, turn(handle.threadId!));
    expect(again.turn).toEqual(first.turn);
    expect(h.state().calls.filter((c) => c.args[1] === 'send')).toHaveLength(1);
  });

  it('adopts a send that reached T3 but whose record was lost, without sending or staging again', async () => {
    const adapter = h.adapter();
    const { handle } = await finishedRun(adapter);
    const message = turn(handle.threadId!).message;
    // The earlier claim staged the parent, unarchived and sent; then `t3 thread send` timed out, so the runner
    // never saved the turn. The agent has written its answer since.
    h.state((s) => {
      s.threads[0]!.thread.archived = false;
      s.nextScript = { runningPolls: 0, files: { 'index.html': PINK } };
    });
    writeFileSync(path.join(runFolder(h.root, handle.runId), 'index.html'), PARENT, 'utf8');
    const lost = await adapter.cli.sendMessage(handle.threadId!, message);

    const next = await sendFollowUp(adapter, turn(handle.threadId!));

    expect(next.turn).toMatchObject({ ordinal: 1, t3RunId: lost.runId });
    expect(h.state().calls.filter((c) => c.args[1] === 'send')).toHaveLength(1);
    await settle(adapter, next);
    expect(await adapter.collect(next, next.turn)).toMatchObject({ ok: true, html: PINK });
    // A turn the user typed in T3 is not a lost send of the next follow-up, which goes out.
    await adapter.cli.sendMessage(handle.threadId!, 'Typed in T3.');
    const other = await sendFollowUp(
      adapter,
      turn(handle.threadId!, { ordinal: 2, message: 'Bigger.' }),
    );
    expect(other.turn.ordinal).toBe(2);
    const sends = h.state().calls.filter((c) => c.args[1] === 'send');
    expect(sends.map((c) => c.stdin)).toEqual([message, 'Typed in T3.', 'Bigger.']);
  });

  it('takes the turn number the server reserved, even past a gap', async () => {
    const adapter = h.adapter();
    const { handle } = await finishedRun(adapter);
    const next = await sendFollowUp(adapter, turn(handle.threadId!, { ordinal: 3 }));
    expect(next.turn.ordinal).toBe(3);
    await expect(sendFollowUp(adapter, turn(handle.threadId!, { ordinal: 2 }))).rejects.toThrow(
      FollowUpRefusedError,
    );
  });

  it('waits while the thread still runs a turn, and stages nothing', async () => {
    const adapter = h.adapter();
    const { handle } = await finishedRun(adapter);
    // The user typed into the thread in T3, and that turn still runs.
    h.state((s) => {
      s.threads[0]!.thread.activeRunId = 'run-typed-in-t3';
      s.threads[0]!.script = { runningPolls: 5 };
    });
    const err = await sendFollowUp(adapter, turn(handle.threadId!)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(FollowUpRefusedError);
    expect((err as Error).message).toMatch(/still running a turn/);
    expect(h.state().calls.filter((c) => c.args[1] === 'send')).toHaveLength(0);
    expect(readFileSync(path.join(runFolder(h.root, handle.runId), 'index.html'), 'utf8')).toBe(
      'scratch',
    );
  });

  it('refuses a parent whose bytes do not match its hash, or another thread than the runner knows', async () => {
    const adapter = h.adapter();
    const { handle } = await finishedRun(adapter);
    await expect(
      sendFollowUp(adapter, turn(handle.threadId!, { parentHtml: `${PARENT}<!-- changed -->` })),
    ).rejects.toThrow(/no longer matches its SHA-256/);
    await expect(sendFollowUp(adapter, turn('thread-of-another-run'))).rejects.toThrow(
      FollowUpRefusedError,
    );
    expect(h.state().calls.filter((c) => c.args[1] === 'send')).toHaveLength(0);
  });

  it('without /mcp an archived thread fails the follow-up for good, without sending', async () => {
    const adapter = h.adapter({ mcp: null });
    const { handle } = await finishedRun(adapter);
    h.state((s) => (s.threads[0]!.thread.archived = true));
    const err = await sendFollowUp(adapter, turn(handle.threadId!)).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/is archived.*Unarchive it in T3/);
    expect((err as { permanent?: boolean }).permanent).toBe(true);
    expect(h.state().calls.filter((c) => c.args[1] === 'send')).toHaveLength(0);
  });
});
