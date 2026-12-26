import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { BoardRun, BoardSnapshot } from '@artscii/shared/batches';
import type { RunWait } from '@artscii/shared/limits';
import { ago, BoardPage, BoardView, StartAnywayView } from './BoardPage.tsx';

const NOW = Date.parse('2026-11-27T10:00:30.000Z');

function run(overrides: Partial<BoardRun>): BoardRun {
  return {
    id: '01RUN',
    purpose: 'generate',
    promptLabel: 'tulip-bloom@v1',
    targetLabel: 'fake-notebook / Claude 4 / claude-opus-5-5',
    hostId: 'fake-notebook',
    model: 'claude-opus-5-5',
    family: 'claude',
    options: {},
    repeat: 1,
    status: 'queued',
    error: null,
    threadId: null,
    threadLink: null,
    job: { status: 'queued', attempts: 0, claimedBy: null, error: null },
    outputId: null,
    judge: null,
    createdAt: '2026-11-27T10:00:00.000Z',
    wait: null,
    startAnyway: null,
    startedOverLimit: null,
    finishedLate: null,
    ...overrides,
  };
}

const snapshot: BoardSnapshot = {
  generatedAt: '2026-11-27T10:00:30.000Z',
  hosts: [
    {
      id: 'fake-notebook',
      name: 'fake-notebook',
      healthy: true,
      lastSeenAt: '2026-11-27T10:00:18.000Z',
      t3Version: 'v0.1.13',
      problem: null,
    },
    {
      id: 'fake-rack',
      name: 'fake-rack',
      healthy: false,
      lastSeenAt: null,
      t3Version: null,
      problem: 'T3 did not answer within 10 s.',
    },
  ],
  batches: [
    {
      id: '01BATCH',
      createdAt: '2026-11-27T10:00:00.000Z',
      note: 'first launch',
      presetName: 'Quick look',
      counts: { running: 1, abandoned: 1, queued: 1, 'needs-approval': 1 },
      runs: [
        run({
          id: '01A',
          status: 'running',
          threadId: 'fake:1',
          threadLink: 'fake://thread/fake:1',
          job: {
            status: 'claimed',
            attempts: 1,
            claimedBy: 'fake-runner:fake-notebook',
            error: null,
          },
        }),
        run({
          id: '01B',
          status: 'abandoned',
          repeat: 2,
          threadLink: 'https://t3.example/thread/2',
          targetLabel: 'fake-notebook / Claude 4 / claude-opus-5-5 max',
          options: { effort: 'max' },
        }),
        run({
          id: '01C',
          hostId: 'fake-rack',
          targetLabel: 'fake-rack / DeepSeek / deepseek-flash',
        }),
        run({ id: '01D', status: 'needs-approval', error: 'The turn ended as needs-approval.' }),
      ],
    },
  ],
  archivePending: [
    {
      runId: '01B',
      batchId: '01BATCH',
      purpose: 'generate',
      promptLabel: 'tulip-bloom@v1',
      targetLabel: 'fake-notebook / Claude 4 / claude-opus-5-5',
      hostId: 'fake-notebook',
      status: 'abandoned',
      threadId: 'th-2',
      threadLink: 'https://t3.example/thread/2',
      detail: 'no /mcp sign-in on fake-notebook',
    },
  ],
};

const noop = () => undefined;
const startAnyway = () => Promise.resolve(null);

function render(s: BoardSnapshot, stream: 'live' | 'reconnecting' = 'live') {
  return renderToStaticMarkup(
    <BoardView
      snapshot={s}
      stream={stream}
      markedBatchId="01BATCH"
      now={NOW}
      archiveBusy={null}
      archiveError={null}
      onArchived={noop}
      onStartAnyway={startAnyway}
    />,
  );
}

const noNew: RunWait = {
  kind: 'limit',
  accountLabel: 'Claude 4',
  state: 'NO-NEW',
  reason: 'week at 95 % (NO-NEW from 90 %).',
  until: '2026-11-28T08:00:00.000Z',
};

function renderRuns(...runs: BoardRun[]) {
  return render({ ...snapshot, batches: [{ ...snapshot.batches[0]!, runs }] });
}

describe('run board', () => {
  it('shows a loading state before the first snapshot', () => {
    expect(renderToStaticMarkup(<BoardPage batchId={null} />)).toContain('Loading the run board');
  });

  it('shows hosts, statuses, thread links and what to do about each run', () => {
    const html = render(snapshot);
    expect(html).toContain('Live: the board updates by itself.');
    expect(html).toContain('fake-notebook</strong> online');
    expect(html).toContain('seen 12 s ago');
    expect(html).toContain('fake-rack</strong> offline');
    expect(html).toContain('T3 did not answer within 10 s.');
    expect(html).toContain('data-marked="true"');
    expect(html).toContain('4 runs: 1 queued, 1 running, 1 abandoned, 1 needs-approval');
    expect(html).toContain('Claimed by fake-runner:fake-notebook.');
    // A link with an unknown scheme is text, a web link is a link.
    expect(html).toContain('<code class="board__thread">fake://thread/fake:1</code>');
    expect(html).toContain('href="https://t3.example/thread/2"');
    expect(html).toContain('Stop the thread in the T3 UI');
    expect(html).toContain('may still be running and spending limit');
    expect(html).toContain('#2');
    expect(html).toContain('Waiting: fake-rack is offline.');
    expect(html).toContain('Look at the thread in T3 to see what it asked for.');
    // The effort each run was sent with, next to its model.
    expect(html).toContain('<span class="board__hint board__effort">effort max</span>');
    expect(html).toContain('<span class="board__hint board__effort">provider default</span>');
  });

  it('says why a queued run waits on the limit gate, with the reset time', () => {
    const waiting = run({
      id: '01WAIT',
      wait: {
        kind: 'limit',
        accountLabel: 'Claude 3',
        state: 'SAVE',
        reason: '5 h at 93 % (SAVE from 90 %).',
        until: '2026-11-27T11:30:00.000Z',
      },
    });
    const batch = { ...snapshot.batches[0]!, runs: [waiting] };
    const html = render({ ...snapshot, batches: [batch] });
    expect(html).toContain('<span class="limit-badge" data-state="SAVE">SAVE</span>');
    expect(html).toContain('Waits on the limit of Claude 3: 5 h at 93 % (SAVE from 90 %).');
    expect(html).toMatch(/Starts 2026-11-27 \d\d:30 at the earliest\./);

    // On an offline host the host is the reason; the gate's note would only confuse.
    const offline = render({
      ...snapshot,
      batches: [{ ...batch, runs: [{ ...waiting, hostId: 'fake-rack' }] }],
    });
    expect(offline).toContain('Waiting: fake-rack is offline.');
    expect(offline).not.toContain('limit-badge');
  });

  it('lists archive-pending runs with their links and a way to mark them', () => {
    const html = render(snapshot);
    expect(html).toContain('Archive pending');
    expect(html).toContain('no /mcp sign-in on fake-notebook');
    expect(html).toContain('Archived in T3');

    const clean = render({ ...snapshot, archivePending: [] });
    expect(clean).toContain('Every run thread is archived.');
  });

  it('labels a judge run, links the output it judges and shows its score', () => {
    const scored = run({
      id: '01JUDGE',
      purpose: 'judge',
      status: 'done',
      targetLabel: 'fake-studio / Claude 1 / claude-opus-5-5',
      threadLink: 'fake://thread/fake:9',
      job: { status: 'done', attempts: 1, claimedBy: null, error: null },
      judge: { outputId: '01JUDGED', overall: 72.5 },
    });
    const invalid = run({
      id: '01BAD',
      purpose: 'judge',
      status: 'failed',
      error: 'answer.criteria.fidelity.score: Too big: expected number to be <=5',
      job: { status: 'done', attempts: 1, claimedBy: null, error: null },
      judge: { outputId: '01JUDGED', overall: null },
    });
    const html = render({
      ...snapshot,
      batches: [{ ...snapshot.batches[0]!, runs: [scored, invalid] }],
      archivePending: [{ ...snapshot.archivePending[0]!, purpose: 'judge' }],
    });
    expect(html).toContain('<tr data-status="done" data-purpose="judge">');
    expect(html.match(/<span class="board__kind">judge<\/span>/g)).toHaveLength(3);
    expect(html).toContain('href="#/outputs/01JUDGED"');
    expect(html).toContain('Judged output');
    expect(html).toContain('Score 72.5 / 100');
    expect(html).toContain('Too big: expected number to be &lt;=5');
    // A generate run has no tag.
    expect(render(snapshot)).not.toContain('board__kind');
  });

  it('says when the stream dropped, and offers a launch when the board is empty', () => {
    const html = render({ ...snapshot, batches: [] }, 'reconnecting');
    expect(html).toContain('Connection lost; reconnecting.');
    expect(html).toContain('No batch launched yet.');
  });

  it('formats how long ago a host was seen', () => {
    expect(ago('2026-11-27T10:00:00.000Z', NOW)).toBe('30 s ago');
    expect(ago('2026-11-27T09:55:00.000Z', NOW)).toBe('5 min ago');
    expect(ago('2026-11-27T08:00:00.000Z', NOW)).toMatch(/^2026-11-27 \d\d:00$/);
  });

  describe('Start anyway', () => {
    it('offers it on a run held in NO-NEW or STALE, and nowhere else', () => {
      expect(renderRuns(run({ id: '01N', wait: noNew }))).toContain('Start anyway…');
      const stale = { ...noNew, state: 'STALE' as const, reason: 'The limit data is old.' };
      expect(renderRuns(run({ id: '01S', wait: stale }))).toContain('Start anyway…');

      for (const wait of [
        { ...noNew, state: 'SAVE' as const },
        { ...noNew, kind: 'parallel' as const, state: 'OK' as const },
        { ...noNew, kind: 'daily-cap' as const, state: 'UNKNOWN' as const },
      ]) {
        expect(renderRuns(run({ id: '01X', wait }))).not.toContain('Start anyway');
      }
      // On an offline host the host is the reason, so there is nothing to start.
      expect(renderRuns(run({ id: '01O', hostId: 'fake-rack', wait: noNew }))).not.toContain(
        'Start anyway',
      );
    });

    it('confirms with the account and its usage', () => {
      const html = renderToStaticMarkup(
        <StartAnywayView
          wait={noNew}
          confirming
          busy={false}
          error={null}
          onAsk={noop}
          onConfirm={noop}
          onCancel={noop}
        />,
      );
      expect(html).toContain(
        'Start this run now, although Claude 4 is in NO-NEW? Week at 95 % (NO-NEW from 90 %). The other runs on Claude 4 ' +
          'stay queued, and its max parallel still holds.',
      );
      expect(html).toContain('>Start anyway</button>');
      expect(html).toContain('>Cancel</button>');
      expect(html).not.toContain('Start anyway…');
    });

    it('shows a refusal under the button', () => {
      const html = renderToStaticMarkup(
        <StartAnywayView
          wait={noNew}
          confirming={false}
          busy={false}
          error="Claude 4 is in SAVE, which Start anyway does not pass."
          onAsk={noop}
          onConfirm={noop}
          onCancel={noop}
        />,
      );
      expect(html).toContain('role="alert"');
      expect(html).toContain('Claude 4 is in SAVE, which Start anyway does not pass.');
    });

    it('says when it is set, and marks a run that started over the limit', () => {
      const set = renderRuns(
        run({
          id: '01SET',
          startAnyway: { setAt: '2026-11-27T10:00:10.000Z', state: 'NO-NEW' },
        }),
      );
      expect(set).toMatch(
        /Start anyway set 2026-11-27 \d\d:00: this run starts at the next claim, past NO-NEW\./,
      );
      expect(set).not.toContain('Start anyway…');

      const started = renderRuns(
        run({
          id: '01OVER',
          status: 'done',
          job: { status: 'done', attempts: 1, claimedBy: null, error: null },
          startedOverLimit: {
            at: '2026-11-27T10:00:20.000Z',
            state: 'STALE',
            accountLabel: 'Claude 2',
            reason: 'The limit data is old.',
          },
        }),
      );
      expect(started).toContain('>over limit</span>');
      expect(started).toMatch(
        /Started over the limit of Claude 2 \(STALE\) at 2026-11-27 \d\d:00, by Start anyway\./,
      );
    });

    it('marks a run whose answer was collected after its timeout', () => {
      const late = renderRuns(
        run({
          id: '01LATE',
          status: 'done',
          job: { status: 'failed', attempts: 1, claimedBy: null, error: 'abandoned' },
          outputId: '01LATEOUTPUT',
          finishedLate: { collectedAt: '2026-11-27T10:33:00.000Z', wallMs: 32 * 60_000 },
        }),
      );
      expect(late).toContain('>late</span>');
      expect(late).toMatch(
        /The turn finished after the timeout \(32 min\); the runner collected its answer at 2026-11-27 \d\d:33\./,
      );
      expect(renderRuns(run({ id: '01INTIME' }))).not.toContain('board__late');
    });

    it('shows no button when the page gives no handler', () => {
      const html = renderToStaticMarkup(
        <BoardView
          snapshot={{
            ...snapshot,
            batches: [{ ...snapshot.batches[0]!, runs: [run({ wait: noNew })] }],
          }}
          stream="live"
          markedBatchId={null}
          now={NOW}
          archiveBusy={null}
          archiveError={null}
          onArchived={noop}
        />,
      );
      expect(html).toContain('Waits on the limit of Claude 4');
      expect(html).not.toContain('Start anyway');
    });
  });
});
