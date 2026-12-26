import { describe, expect, it } from 'vitest';
import { fixture } from '../../test/fake-t3-state.ts';
import { threadSchema, type T3Thread, type T3ThreadShow } from './schemas.ts';
import { turnRunIds, waitsInT3 } from './turn-runs.ts';

const recorded = fixture<{ stdout: { thread: Record<string, unknown> } }>('thread-show-claude')
  .stdout.thread;
const run = (n: number) => `run:thread:mcp%3Aowl:ordinal:${n}`;

function thread(overrides: Record<string, unknown> = {}, base = recorded): T3Thread {
  return threadSchema.parse({ ...base, activeRunId: null, ...overrides });
}

function show(
  messages: T3ThreadShow['messages'],
  overrides: Record<string, unknown> = {},
): T3ThreadShow {
  return { thread: thread(overrides), messages, error: null };
}

describe('waitsInT3', () => {
  it('reads a waiting status or a thread wait as not over', () => {
    expect(waitsInT3(thread({ status: 'waiting' }))).toBe(true);
    expect(
      waitsInT3(thread({ status: 'waiting', pendingBackgroundTasks: [{ kind: 'subagent' }] })),
    ).toBe(true);
    expect(waitsInT3(thread({ status: 'idle', blockedOnThreadWait: true }))).toBe(true);
  });

  it('reads a completed thread with a background command or monitor left running as over', () => {
    // T3 lists them but does not hold the turn open for them (backgroundWorkHoldsCompletion), so the status stays
    // `completed`; waiting on them would abandon a finished turn at its timeout.
    const left = [
      { kind: 'command', awaited: false },
      { kind: 'monitor', awaited: false },
    ];
    expect(waitsInT3(thread({ status: 'completed', pendingBackgroundTasks: left }))).toBe(false);
  });

  it('reads a completed or failed thread with nothing pending as over', () => {
    expect(waitsInT3(thread({ status: 'completed' }))).toBe(false);
    expect(waitsInT3(thread({ status: 'interrupted', pendingBackgroundTasks: [] }))).toBe(false);
  });

  it('takes the fields as absent when a nightly drops or retypes them, instead of failing the poll', () => {
    const t = { ...recorded } as Record<string, unknown>;
    delete t.pendingBackgroundTasks;
    delete t.blockedOnThreadWait;
    expect(waitsInT3(thread({ status: 'completed' }, t))).toBe(false);
    const retyped = thread({
      status: 'completed',
      pendingBackgroundTasks: 'two',
      blockedOnThreadWait: 'yes',
    });
    expect(retyped.pendingBackgroundTasks).toBeUndefined();
    expect(waitsInT3(retyped)).toBe(false);
  });
});

describe('turnRunIds', () => {
  it('takes the runs T3 started itself as the turn’s, as on run 01J00000000000000000000002', () => {
    const s = show(
      [
        { role: 'user', runId: run(1), text: 'Make an owl.' },
        { role: 'assistant', runId: run(1), text: 'Waiting for the remote screenshot run.' },
        { role: 'assistant', runId: run(2), text: 'Re-shooting the loop.' },
        { role: 'assistant', runId: run(3), text: 'The piece is finished.' },
      ],
      { latestRunId: run(3) },
    );
    expect(turnRunIds(s, run(1))).toEqual([run(1), run(2), run(3)]);
  });

  it('stops at a run that a user message started: that is someone else’s turn', () => {
    const s = show(
      [
        { role: 'user', runId: run(1), text: 'Make an owl.' },
        { role: 'assistant', runId: run(1), text: 'Waiting.' },
        { role: 'assistant', runId: run(2), text: 'Done.' },
        { role: 'user', runId: run(3), text: 'open the finished page for me' },
        { role: 'assistant', runId: run(3), text: 'Here it is.' },
      ],
      { latestRunId: run(4) },
    );
    expect(turnRunIds(s, run(1))).toEqual([run(1), run(2)]);
    expect(turnRunIds(s, run(3))).toEqual([run(3), run(4)]);
  });

  it('stops at a user message without a run id too', () => {
    const s = show(
      [
        { role: 'user', runId: run(1), text: 'Make an owl.' },
        { role: 'user', runId: null, text: 'hello?' },
      ],
      { latestRunId: run(2), activeRunId: run(2) },
    );
    expect(turnRunIds(s, run(1))).toEqual([run(1)]);
  });

  it('counts a run T3 just started, with no message yet, as the turn’s', () => {
    const s = show(
      [
        { role: 'user', runId: run(1), text: 'Make an owl.' },
        { role: 'assistant', runId: run(1), text: 'Waiting.' },
      ],
      { latestRunId: run(2), activeRunId: run(2) },
    );
    expect(turnRunIds(s, run(1))).toEqual([run(1), run(2)]);
  });

  it('gives only the own run when the thread has no message of it, so later runs look like someone else’s', () => {
    const s = show([{ role: 'assistant', runId: run(2), text: 'x' }], { latestRunId: run(2) });
    expect(turnRunIds(s, run(1))).toEqual([run(1)]);
  });
});
