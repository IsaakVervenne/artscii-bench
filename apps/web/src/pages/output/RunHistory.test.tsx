import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { RunHistory } from '@artscii/shared/followups';
import type { OutputDetail } from '@artscii/shared/runs';
import { outputsHref } from '../../routes.ts';
import { RunHistoryView } from './RunHistory.tsx';

const R0 = '01JOUT000000000000000000R0';
const R1 = '01JOUT000000000000000000R1';

const OUTPUT = {
  id: R1,
  runId: '01JRUN0000000000000000000A',
  round: 1,
  target: { hostId: 'notebook', hostKind: 't3' },
} as unknown as OutputDetail;

const HISTORY: RunHistory = {
  runId: '01JRUN0000000000000000000A',
  hostKind: 't3',
  mode: 'agentic',
  runStatus: 'done',
  threadLink: null,
  turns: [
    {
      ordinal: 0,
      kind: 'initial',
      status: 'done',
      error: null,
      requestedAt: '2026-11-27T10:00:00.000Z',
      completedAt: '2026-11-27T10:02:00.000Z',
      text: null,
      output: { id: R0, round: 0, source: 'initial', parentOutputId: null, createdAt: '' },
    },
    {
      ordinal: 1,
      kind: 'followup',
      status: 'done',
      error: null,
      requestedAt: '2026-11-27T11:00:00.000Z',
      completedAt: '2026-11-27T11:03:00.000Z',
      text: 'Make it pink.',
      output: { id: R1, round: 1, source: 'followup', parentOutputId: R0, createdAt: '' },
    },
  ],
  followUps: [],
  latestOutputId: R1,
  blocked: null,
  startedOverLimit: null,
};

const render = (history: RunHistory, output: OutputDetail = OUTPUT) =>
  renderToStaticMarkup(
    <RunHistoryView output={output} history={history} onSent={() => undefined} />,
  );

describe('run history', () => {
  it('says on the first answer when Start anyway started the run over the limit', () => {
    const html = render({
      ...HISTORY,
      startedOverLimit: {
        at: '2026-11-27T10:00:00.000Z',
        state: 'NO-NEW',
        accountLabel: 'Claude 4',
        reason: 'week at 95 % (NO-NEW from 90 %).',
      },
    });
    expect(html).toContain('first answer · started over the limit (NO-NEW) · ');
    expect(html.match(/started over the limit/g)).toHaveLength(1);
  });

  it('lists the rounds with their follow-up text, marks this output and links parent and chain', () => {
    const html = render(HISTORY);
    expect(html).toContain('Round 0');
    expect(html).toContain('Round 1');
    expect(html).toContain('Make it pink.');
    expect(html.match(/run-history__item--current/g)).toHaveLength(1);
    expect(html).toContain(`href="${outputsHref([R0])}"`);
    expect(html).toContain(`href="${outputsHref([R0, R1])}"`);
    expect(html).toContain('Compare all rounds side by side');
    // The latest output of a T3 run gets the box with one text field and a send button.
    expect(html).toContain('Follow-up on round 1');
    expect(html).toContain('Send follow-up');
    expect(html).not.toContain('Message to copy');
  });

  it('on an older output, points to the latest one instead of offering the box', () => {
    const older = { ...OUTPUT, id: R0, round: 0 } as OutputDetail;
    const html = render(HISTORY, older);
    expect(html).not.toContain('Send follow-up');
    expect(html).toContain('continue from the run&#x27;s latest output, round 1');
    expect(html).toContain(`href="${outputsHref([R1])}"`);
  });

  it('shows a queued follow-up and why no second one can go out', () => {
    const html = render({
      ...HISTORY,
      followUps: [
        {
          jobId: '01JJOB',
          ordinal: 2,
          status: 'queued',
          text: 'Bigger.',
          error: null,
          createdAt: '2026-11-27T12:00:00.000Z',
          updatedAt: '2026-11-27T12:00:00.000Z',
        },
      ],
      blocked: 'A follow-up (turn 2) is on its way. Wait until it ends.',
    });
    expect(html).toContain('Turn 2');
    expect(html).toContain('follow-up · queued');
    expect(html).toContain('Bigger.');
    expect(html).toContain('is on its way');
    expect(html).not.toContain('Send follow-up');
  });

  it('a manual run shows the message to copy and a field for the answer', () => {
    const manual = { ...OUTPUT, target: { hostId: 'manual', hostKind: 'manual' } } as OutputDetail;
    const html = render({ ...HISTORY, hostKind: 'manual' }, manual);
    expect(html).toContain('aria-label="Message to copy"');
    expect(html).toContain('Copy message');
    expect(html).toContain('Save and render');
  });

  it('a fake launcher run says the follow-up goes to the fake launcher, not to a T3 thread', () => {
    const fake = { ...OUTPUT, target: { hostId: 'fake-notebook', hostKind: 't3' } } as OutputDetail;
    const html = render(HISTORY, fake);
    expect(html).toContain('Goes to the fake launcher on');
    expect(html).not.toContain('T3 thread on');
    expect(html).toContain('Send follow-up');
  });

  it('a failed turn shows its error and no output link', () => {
    const html = render({
      ...HISTORY,
      turns: [
        ...HISTORY.turns,
        {
          ordinal: 2,
          kind: 'followup',
          status: 'failed',
          error: 'no-html: the reply had no html block',
          requestedAt: '2026-11-27T12:00:00.000Z',
          completedAt: '2026-11-27T12:01:00.000Z',
          text: 'Bluer.',
          output: null,
        },
      ],
    });
    expect(html).toContain('Turn 2');
    expect(html).toContain('follow-up · failed');
    expect(html).toContain('no-html: the reply had no html block');
  });
});
