// The late watch's own step: what it hands the server once the adapter says a turn is done. The adapter's
// decisions are tested against the fake CLI in runner/src/t3cli/adapter.test.ts; this stubs the adapter.
import { describe, expect, it } from 'vitest';
import type { CollectedOutput, RunHandle } from '@artscii/shared/launcher';
import type { T3CliAdapter } from '../t3cli/adapter.ts';
import { createLateWatch } from './late-watch.ts';

const handle: RunHandle = {
  hostId: 'notebook',
  runId: '01JRUN0000000000000000000A',
  threadId: 'mcp:thread',
  threadLink: null,
  turn: { ordinal: 0, t3RunId: 'run:1', requestedAt: '2026-11-27T10:00:00.000Z' },
};
const DOC = '<!DOCTYPE html><html><body>owl</body></html>';

function watchWith(note: string | null, collected: CollectedOutput) {
  const delivered: CollectedOutput[] = [];
  const settled: string[] = [];
  const adapter = {
    hostId: 'notebook',
    lateCandidates: () => [handle.runId],
    lateCheck: async () => ({ state: 'done' as const, handle, note }),
    collect: async () => collected,
    turnMetrics: () => null,
    settleLate: (_runId: string, outcome: string) => settled.push(outcome),
  } as unknown as T3CliAdapter;
  const watch = createLateWatch({
    adapter,
    server: {
      deliverLate: (_h, c) => {
        delivered.push(c);
        return { stored: 'delivered' };
      },
    },
    log: { info: () => undefined, warn: () => undefined },
  });
  return { watch, delivered, settled };
}

describe('late watch delivery', () => {
  it('adds the note about a later message on the thread to the output warnings', async () => {
    const note = 'Another message was sent on this run’s thread in T3 after this turn finished.';
    const { watch, delivered, settled } = watchWith(note, {
      ok: true,
      html: DOC,
      extraction: 'file',
      warnings: ['first'],
      reportedModel: null,
    });
    expect(await watch.pass()).toMatchObject({ looked: 1, collected: 1 });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ ok: true, warnings: ['first', note] });
    expect(settled).toEqual(['collected']);
  });

  it('delivers the warnings unchanged without a note', async () => {
    const { watch, delivered } = watchWith(null, {
      ok: true,
      html: DOC,
      extraction: 'file',
      warnings: [],
      reportedModel: null,
    });
    await watch.pass();
    expect(delivered[0]).toMatchObject({ ok: true, warnings: [] });
  });
});
