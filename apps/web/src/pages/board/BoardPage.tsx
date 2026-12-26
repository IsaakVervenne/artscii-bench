import { Fragment, useEffect, useState } from 'react';
import {
  BOARD_STREAM_PATH,
  archivedByHandPath,
  effortText,
  finishedLateText,
  runAdvice,
  startAnywayPath,
  type ArchivePendingRun,
  type BoardBatch,
  type BoardHost,
  type BoardRun,
  type BoardSnapshot,
} from '@artscii/shared/batches';
import { isOverridable, type RunWait } from '@artscii/shared/limits';
import { RUN_STATUSES } from '@artscii/shared/runs';
import { errorText, postJson, SERVER_DOWN } from '../../api.ts';
import { Id } from '../../components/Id.tsx';
import { RunWaitNote } from '../../components/limits/LimitState.tsx';
import { formatTime } from '../../format.ts';
import { launchHref, outputsHref } from '../../routes.ts';
import { useDesignedTheme } from '../../themes/layout.ts';
import { UNAUTHORIZED_EVENT } from '../sign-in/session.ts';
import { followBoardStream, type StreamState } from './stream.ts';
import './BoardPage.css';

/** "12 s ago", "4 min ago", or the time for anything older than an hour. */
export function ago(iso: string, now: number): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (Number.isNaN(seconds)) return iso;
  if (seconds < 60) return `${seconds} s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  return formatTime(iso);
}

/** Only web links become links; a fake or unknown scheme is shown as text. */
function ThreadLink({ link, id }: { link: string | null; id: string | null }) {
  if (link && /^https?:\/\//i.test(link)) {
    return (
      <a href={link} target="_blank" rel="noreferrer">
        Open in T3
      </a>
    );
  }
  if (link ?? id) return <code className="board__thread">{link ?? id}</code>;
  return <span className="board__hint">no thread yet</span>;
}

function hostState(h: BoardHost): { text: string; state: 'online' | 'offline' | 'unknown' } {
  if (h.healthy === null) return { text: 'not checked yet', state: 'unknown' };
  return h.healthy ? { text: 'online', state: 'online' } : { text: 'offline', state: 'offline' };
}

function Hosts({ hosts, now }: { hosts: BoardHost[]; now: number }) {
  if (hosts.length === 0) {
    return <p className="board__hint">No T3 host has reported yet.</p>;
  }
  return (
    <ul className="board__hosts" aria-label="Hosts">
      {hosts.map((h) => {
        const s = hostState(h);
        return (
          <li key={h.id} data-state={s.state}>
            <strong>{h.name}</strong> {s.text}
            {h.lastSeenAt ? (
              <span className="board__hint"> · seen {ago(h.lastSeenAt, now)}</span>
            ) : null}
            {h.problem ? <div className="board__problem">{h.problem}</div> : null}
          </li>
        );
      })}
    </ul>
  );
}

function statusLine(run: BoardRun, offline: boolean): string | null {
  if (run.status === 'queued' && offline) return `Waiting: ${run.hostId} is offline.`;
  if (run.status === 'queued' && run.job?.error) return run.job.error;
  if (run.status === 'running' && run.job?.claimedBy) return `Claimed by ${run.job.claimedBy}.`;
  return run.error;
}

/**
 * "host / instance / model", each part in its own span, so a designed theme can keep a part whole and let a
 * long target break only between the parts (themes/wide.css). Plain gets the bare label, as before themes.
 */
function TargetLabel({ label }: { label: string }) {
  const designed = useDesignedTheme();
  if (!designed) return label;
  const parts = label.split(' / ');
  return parts.map((part, i) => (
    <Fragment key={i}>
      {i > 0 ? ' / ' : null}
      <span className="board__target-part">{part}</span>
    </Fragment>
  ));
}

/** "72.5": an overall score as the scoring page writes it. */
function overallText(overall: number): string {
  return overall.toFixed(1).replace(/\.0$/, '');
}

/**
 * A judge run's prompt cell starts with this tag: its prompt is the judged output's, so without it a judge
 * run reads like another generate run of that prompt.
 */
function PromptCell({ purpose, label }: { purpose: BoardRun['purpose']; label: string }) {
  return (
    <td>
      {purpose === 'judge' ? <span className="board__kind">judge</span> : null}
      <Id>{label}</Id>
    </td>
  );
}

/** Posts "Start anyway" for a run; resolves to the error to show, or null once the server took it. */
export type StartAnywayHandler = (runId: string) => Promise<string | null>;

/** "Week at 95 % (NO-NEW from 90 %).": the gate's reason as a sentence of its own. */
function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export interface StartAnywayViewProps {
  wait: RunWait;
  confirming: boolean;
  busy: boolean;
  error: string | null;
  onAsk: () => void;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * "Start anyway" on a run the limit gate holds in NO-NEW or STALE: a button, then a confirm in the same
 * cell that names the account and its usage. Inline rather than `window.confirm`, so it reads like the rest of the
 * board and a screenshot shows it. Pure, so a test can render each step.
 */
export function StartAnywayView(props: StartAnywayViewProps) {
  const { wait, confirming, busy, error } = props;
  const account = wait.accountLabel;
  return (
    <div className="board__start-anyway">
      {confirming ? (
        <div className="board__confirm" role="group" aria-label="Start anyway">
          <p>
            Start this run now, although {account} is in {wait.state}? {sentence(wait.reason)} The
            other runs on {account} stay queued, and its max parallel still holds.
          </p>
          <div className="board__confirm-actions">
            <button type="button" disabled={busy} onClick={props.onConfirm}>
              Start anyway
            </button>
            <button type="button" disabled={busy} onClick={props.onCancel}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <button type="button" onClick={props.onAsk}>
          Start anyway…
        </button>
      )}
      {error ? (
        <p className="board__problem" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function StartAnyway({
  runId,
  wait,
  onStart,
}: {
  runId: string;
  wait: RunWait;
  onStart: StartAnywayHandler;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function confirm() {
    setBusy(true);
    setError(null);
    // On success the board's stream brings the run back with "Start anyway set", and this button goes away.
    const problem = await onStart(runId);
    setBusy(false);
    setConfirming(false);
    setError(problem);
  }
  return (
    <StartAnywayView
      wait={wait}
      confirming={confirming}
      busy={busy}
      error={error}
      onAsk={() => {
        setError(null);
        setConfirming(true);
      }}
      onConfirm={() => void confirm()}
      onCancel={() => setConfirming(false)}
    />
  );
}

/** What "Start anyway" left on a run: set and waiting for its claim, or started over the limit. */
function OverLimitNotes({ run }: { run: BoardRun }) {
  const set = run.startAnyway;
  const started = run.startedOverLimit;
  return (
    <>
      {set ? (
        <div className="board__over-limit-note">
          {`Start anyway set ${formatTime(set.setAt)}: this run starts at the next claim, past ${set.state}.`}
        </div>
      ) : null}
      {started ? (
        <div className="board__over-limit-note">
          {`Started over the limit of ${started.accountLabel} (${started.state}) at ${formatTime(started.at)}, by Start anyway.`}
        </div>
      ) : null}
    </>
  );
}

function RunRow({
  run,
  offline,
  onStartAnyway,
}: {
  run: BoardRun;
  offline: boolean;
  onStartAnyway: StartAnywayHandler | undefined;
}) {
  const advice = runAdvice(run);
  const line = statusLine(run, offline);
  // The same condition as the wait note: an offline host is the reason first, and the gate passes nothing else.
  const held = run.wait && !offline ? run.wait : null;
  const startable =
    onStartAnyway !== undefined &&
    held !== null &&
    held.kind === 'limit' &&
    isOverridable(held.state) &&
    run.startAnyway === null
      ? { wait: held, onStart: onStartAnyway }
      : null;
  return (
    <tr data-status={run.status} data-purpose={run.purpose}>
      <PromptCell purpose={run.purpose} label={run.promptLabel} />
      <td className="board__target">
        <TargetLabel label={run.targetLabel} />
        {run.repeat > 1 ? <span className="board__hint"> #{run.repeat}</span> : null}
        {/* The effort the run was sent with, next to the model: two efforts are two different results. */}
        <span className="board__hint board__effort">{effortText(run.options)}</span>
      </td>
      <td>
        <span className="board__status" data-status={run.status}>
          {run.status}
        </span>
        {run.startedOverLimit ? (
          <span
            className="board__over-limit"
            title={`Started over the limit of ${run.startedOverLimit.accountLabel} (${run.startedOverLimit.state}) by Start anyway`}
          >
            over limit
          </span>
        ) : null}
        {run.finishedLate ? (
          <span
            className="board__late"
            title={`The turn ${finishedLateText(run.finishedLate.wallMs)}; the runner collected its answer at ${formatTime(run.finishedLate.collectedAt)}`}
          >
            late
          </span>
        ) : null}
        {run.job && run.job.attempts > 1 ? (
          <span className="board__hint"> claim {run.job.attempts}</span>
        ) : null}
      </td>
      <td className="board__thread-cell">
        <ThreadLink link={run.threadLink} id={run.threadId} />
        {run.outputId ? (
          <>
            {' '}
            <a href={outputsHref([run.outputId])}>Output</a>
          </>
        ) : null}
        {run.judge ? (
          <>
            {' '}
            <a href={outputsHref([run.judge.outputId])}>Judged output</a>
          </>
        ) : null}
      </td>
      <td>
        {run.judge?.overall != null ? (
          <div className="board__score">Score {overallText(run.judge.overall)} / 100</div>
        ) : null}
        {advice ? <div className="board__advice">{advice}</div> : null}
        <OverLimitNotes run={run} />
        {run.finishedLate ? (
          <div className="board__late-note">
            {`The turn ${finishedLateText(run.finishedLate.wallMs)}; the runner collected its answer at ${formatTime(run.finishedLate.collectedAt)}.`}
          </div>
        ) : null}
        {/* An offline host is the first reason; the limit gate only matters once a runner could claim. */}
        {held ? <RunWaitNote wait={held} /> : null}
        {startable ? <StartAnyway runId={run.id} {...startable} /> : null}
        {line ? <div className="board__line">{line}</div> : null}
      </td>
    </tr>
  );
}

function countsText(batch: BoardBatch): string {
  return RUN_STATUSES.filter((s) => batch.counts[s])
    .map((s) => `${batch.counts[s]} ${s}`)
    .join(', ');
}

function Batch({
  batch,
  marked,
  offlineHosts,
  onStartAnyway,
}: {
  batch: BoardBatch;
  marked: boolean;
  offlineHosts: Set<string>;
  onStartAnyway: StartAnywayHandler | undefined;
}) {
  return (
    <article className="board__batch" data-marked={marked || undefined} id={`batch-${batch.id}`}>
      <h3>
        Batch of {formatTime(batch.createdAt)}
        {batch.presetName ? (
          <span className="board__hint"> · preset {batch.presetName}</span>
        ) : null}
      </h3>
      {batch.note ? <p className="board__note">{batch.note}</p> : null}
      <p className="board__counts">
        {batch.runs.length} run{batch.runs.length === 1 ? '' : 's'}: {countsText(batch)}
      </p>
      <table className="board__runs">
        <thead>
          <tr>
            <th>Prompt</th>
            <th>Target</th>
            <th>Status</th>
            <th>Thread</th>
            <th>Notes</th>
          </tr>
        </thead>
        <tbody>
          {batch.runs.map((r) => (
            <RunRow
              key={r.id}
              run={r}
              offline={offlineHosts.has(r.hostId)}
              onStartAnyway={onStartAnyway}
            />
          ))}
        </tbody>
      </table>
    </article>
  );
}

export interface ArchivePendingProps {
  pending: BoardSnapshot['archivePending'];
  busy: string | null;
  error: string | null;
  onArchived: (runId: string) => void;
}

export function ArchivePending({ pending, busy, error, onArchived }: ArchivePendingProps) {
  return (
    <section className="board__archive" aria-labelledby="archive-pending">
      <h3 id="archive-pending">Archive pending</h3>
      {pending.length === 0 ? (
        <p className="board__hint">Every run thread is archived. Nothing to clean up in T3.</p>
      ) : (
        <>
          <p>
            The runner could not archive these threads, so they still show in the T3 sidebar.
            Archive each one in T3, then mark it here.
          </p>
          <table className="board__runs">
            <thead>
              <tr>
                <th>Prompt</th>
                <th>Target</th>
                <th>Status</th>
                <th>Why</th>
                <th>Thread</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {pending.map((r: ArchivePendingRun) => (
                <tr key={r.runId} data-purpose={r.purpose}>
                  <PromptCell purpose={r.purpose} label={r.promptLabel} />
                  <td className="board__target">
                    <TargetLabel label={r.targetLabel} />
                  </td>
                  <td>
                    <span className="board__status" data-status={r.status}>
                      {r.status}
                    </span>
                  </td>
                  <td>{r.detail ?? 'not recorded'}</td>
                  <td>
                    <ThreadLink link={r.threadLink} id={r.threadId} />
                  </td>
                  <td>
                    <button
                      type="button"
                      disabled={busy === r.runId}
                      onClick={() => onArchived(r.runId)}
                    >
                      Archived in T3
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {error ? <p className="board__problem">{error}</p> : null}
    </section>
  );
}

export interface BoardViewProps {
  snapshot: BoardSnapshot;
  stream: StreamState;
  markedBatchId: string | null;
  now: number;
  archiveBusy: string | null;
  archiveError: string | null;
  onArchived: (runId: string) => void;
  /** "Start anyway" on a run held in NO-NEW or STALE; without it the board shows no such button. */
  onStartAnyway?: StartAnywayHandler;
}

/** The whole board for one snapshot. Pure, so a test can render every state without a server. */
export function BoardView(props: BoardViewProps) {
  const { snapshot, stream, markedBatchId, now } = props;
  const offlineHosts = new Set(snapshot.hosts.filter((h) => h.healthy === false).map((h) => h.id));
  return (
    <>
      <p className="board__stream" data-stream={stream} role="status">
        {stream === 'live'
          ? 'Live: the board updates by itself.'
          : stream === 'connecting'
            ? 'Connecting…'
            : 'Connection lost; reconnecting. What you see may be out of date.'}
      </p>
      <Hosts hosts={snapshot.hosts} now={now} />
      <ArchivePending
        pending={snapshot.archivePending}
        busy={props.archiveBusy}
        error={props.archiveError}
        onArchived={props.onArchived}
      />
      <section aria-label="Batches">
        {snapshot.batches.length === 0 ? (
          <p>
            No batch launched yet. <a href={launchHref}>Launch one</a>.
          </p>
        ) : (
          snapshot.batches.map((b) => (
            <Batch
              key={b.id}
              batch={b}
              marked={b.id === markedBatchId}
              offlineHosts={offlineHosts}
              onStartAnyway={props.onStartAnyway}
            />
          ))
        )}
      </section>
    </>
  );
}

/** Follows the board over SSE (stream.ts); a refused stream shows the sign-in page like any other 401. */
function useBoardStream(): { snapshot: BoardSnapshot | null; stream: StreamState } {
  const [snapshot, setSnapshot] = useState<BoardSnapshot | null>(null);
  const [stream, setStream] = useState<StreamState>('connecting');
  useEffect(
    () =>
      followBoardStream(BOARD_STREAM_PATH, {
        snapshot: setSnapshot,
        state: setStream,
        unauthorized: () => window.dispatchEvent(new Event(UNAUTHORIZED_EVENT)),
      }),
    [],
  );
  return { snapshot, stream };
}

/** The board opens a new stream by itself (stream.ts), so it does not ask for a reload like SERVER_DOWN does. */
export const BOARD_DOWN =
  'Server not reachable. Start it with npm run dev; the board reconnects by itself once it answers.';

/** The live run board. */
export function BoardPage({ batchId }: { batchId: string | null }) {
  const { snapshot, stream } = useBoardStream();
  const [now, setNow] = useState(() => Date.now());
  const [archiveBusy, setArchiveBusy] = useState<string | null>(null);
  const [archiveError, setArchiveError] = useState<string | null>(null);

  // "seen 12 s ago" keeps counting between snapshots.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, []);

  async function markArchived(runId: string) {
    setArchiveBusy(runId);
    setArchiveError(null);
    try {
      const res = await postJson(archivedByHandPath(runId), {});
      if (!res.ok) setArchiveError(errorText(res, 'The run could not be marked as archived.'));
    } catch {
      setArchiveError(SERVER_DOWN);
    } finally {
      setArchiveBusy(null);
    }
  }

  async function startAnyway(runId: string): Promise<string | null> {
    try {
      const res = await postJson(startAnywayPath(runId), {});
      return res.ok ? null : errorText(res, 'Start anyway did not go through.');
    } catch {
      return SERVER_DOWN;
    }
  }

  return (
    <section className="board">
      <h2>Run board</h2>
      {snapshot === null ? (
        <p role="status">{stream === 'reconnecting' ? BOARD_DOWN : 'Loading the run board…'}</p>
      ) : (
        <BoardView
          snapshot={snapshot}
          stream={stream}
          markedBatchId={batchId}
          now={now}
          archiveBusy={archiveBusy}
          archiveError={archiveError}
          onArchived={(id) => void markArchived(id)}
          onStartAnyway={startAnyway}
        />
      )}
    </section>
  );
}
