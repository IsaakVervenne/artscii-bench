import { useEffect, useState } from 'react';
import {
  RUNS_INCLUDE_FLAGGED_QUERY,
  RUNS_PATH,
  type RunFlag,
  type RunSummary,
} from '@artscii/shared/runs';
import { errorText, getJson, SERVER_DOWN } from '../../api.ts';
import { Id, NBSP } from '../../components/Id.tsx';
import { useDesignedTheme } from '../../themes/layout.ts';
import { flagsText, formatTime } from '../../format.ts';
import { MAX_COMPARED_OUTPUTS, newRunHref, outputsHref } from '../../routes.ts';
import { RunFlagControl } from './RunFlagControl.tsx';
import './OutputPage.css';

type Loaded =
  { kind: 'loading' } | { kind: 'ready'; runs: RunSummary[] } | { kind: 'error'; message: string };

/**
 * The date and the time as two spans, each kept whole by a designed theme, so a narrow Saved column breaks only
 * between them: a bare "2026-01-12 16:03" broke at its hyphens ("2026-" / "01-12").
 */
function timeParts(iso: string) {
  const [date, time] = formatTime(iso).split(' ');
  return time === undefined ? (
    date
  ) : (
    <>
      <span>{date}</span> <span>{time}</span>
    </>
  );
}

interface RunRowProps {
  run: RunSummary;
  designed: boolean;
  picked: boolean;
  onPick: (outputId: string) => void;
  onFlag: (flag: RunFlag | null) => void;
}

/**
 * One run. A judge run (ADR 0019) has no output of its own and carries the judged output's prompt, so its
 * prompt carries the same `judge` tag as on the run board and its Output cell links the judged output; it
 * has nothing to compare. The flag stays as for any run: RunFlagControl offers it on manual hosts only, and
 * a judge run always runs on a T3 host. Were T3 runs ever flaggable, flagging a judge run would drop its score
 * through countedScore(), which is what "this verdict was a mistake" should mean.
 */
export function RunRow({ run, designed, picked, onPick, onFlag }: RunRowProps) {
  const judge = run.purpose === 'judge';
  const linkSpansFlag =
    judge &&
    run.outputId === null &&
    run.judgedOutputId !== null &&
    run.target.hostKind !== 'manual';
  return (
    <tr className={run.flag ? 'run-list__flagged' : undefined} data-purpose={run.purpose}>
      <td>
        {run.outputId && (
          <input
            type="checkbox"
            aria-label={`Compare the output of ${run.promptLabel} by ${run.target.model}`}
            checked={picked}
            onChange={() => onPick(run.outputId!)}
          />
        )}
      </td>
      <td className="run-list__time">
        {designed ? timeParts(run.createdAt) : formatTime(run.createdAt)}
      </td>
      <td className="run-list__prompt">
        {judge && <span className="run-list__kind">judge</span>}
        <Id>{run.promptLabel}</Id>
      </td>
      <td className="run-list__target">
        {designed ? (
          <>
            <Id>{run.target.model}</Id>
            {`${NBSP}· ${run.target.family}`}
            {run.target.hostKind === 'manual' && `${NBSP}· manual`}
          </>
        ) : (
          <>
            {run.target.model} · {run.target.family}
            {run.target.hostKind === 'manual' && ' · manual'}
          </>
        )}
      </td>
      <td className="run-list__mode">
        {flagsText(run.mode, run.webAllowed, run.subagentsAllowed, run.solidBackingAllowed)}
      </td>
      <td
        className={
          run.status === 'failed' ? 'run-list__status run-list__failed' : 'run-list__status'
        }
        data-status={run.status}
      >
        {designed ? (
          <>
            {run.status}
            {/* Its own span, so the theme lets the error wrap while the status word stays whole: an error on
                one line pushed Output and Mistake? off the screen. */}
            {run.error && <span className="run-list__error">: {run.error}</span>}
          </>
        ) : run.error ? (
          // Plain keeps one text run: split at a span, its glyphs moved by a subpixel.
          `${run.status}: ${run.error}`
        ) : (
          run.status
        )}
      </td>
      {/* The flag is offered on manual hosts only, so a judge run on a T3 host has an empty Mistake cell: its
          wider link spans it rather than widening the Output column of a table that is tight on 1500 px. */}
      {linkSpansFlag ? (
        <td className="run-list__open" colSpan={2}>
          <a href={outputsHref([run.judgedOutputId!])}>Judged output</a>
        </td>
      ) : (
        <>
          <td className="run-list__open">
            {run.outputId ? <a href={outputsHref([run.outputId])}>Open</a> : '—'}
          </td>
          <td>
            <RunFlagControl
              runId={run.id}
              hostKind={run.target.hostKind}
              flag={run.flag}
              onChange={onFlag}
            />
          </td>
        </>
      )}
    </tr>
  );
}

/**
 * The latest runs, newest first. Ticking two or more outputs opens them side by side. Runs flagged as entered
 * by mistake are left out unless "Show flagged runs" is on. AI judge runs are listed too, tagged (RunRow).
 */
export function RunList() {
  // A designed theme joins each " · " in a target to the part before it, so a wrapped line never starts with
  // the dot; plain renders the target exactly as before themes.
  const designed = useDesignedTheme();
  const [state, setState] = useState<Loaded>({ kind: 'loading' });
  const [picked, setPicked] = useState<string[]>([]);
  const [showFlagged, setShowFlagged] = useState(false);

  useEffect(() => {
    const abort = new AbortController();
    getJson(showFlagged ? `${RUNS_PATH}?${RUNS_INCLUDE_FLAGGED_QUERY}` : RUNS_PATH, abort.signal)
      .then((res) => {
        if (res.ok && Array.isArray(res.body))
          setState({ kind: 'ready', runs: res.body as RunSummary[] });
        else
          setState({
            kind: 'error',
            message: errorText(res, 'The run list could not be loaded. Reload the page.'),
          });
      })
      .catch(() => {
        if (!abort.signal.aborted) setState({ kind: 'error', message: SERVER_DOWN });
      });
    return () => abort.abort();
  }, [showFlagged]);

  const toggle = (id: string) =>
    setPicked((now) => (now.includes(id) ? now.filter((x) => x !== id) : [...now, id]));

  // The row stays until the next load, so "Undo" is right where the user just clicked.
  const setFlag = (runId: string, flag: RunFlag | null) =>
    setState((now) =>
      now.kind === 'ready'
        ? { ...now, runs: now.runs.map((r) => (r.id === runId ? { ...r, flag } : r)) }
        : now,
    );

  return (
    <section className="run-list">
      <h2>Runs</h2>
      <div className="run-list__actions">
        <a href={newRunHref}>New manual run</a>
        {picked.length >= 2 && picked.length <= MAX_COMPARED_OUTPUTS && (
          <a href={outputsHref(picked)}>Compare {picked.length} outputs side by side</a>
        )}
        {picked.length > MAX_COMPARED_OUTPUTS && (
          <span>Pick at most {MAX_COMPARED_OUTPUTS} outputs to compare.</span>
        )}
        <label>
          <input
            type="checkbox"
            checked={showFlagged}
            onChange={(e) => setShowFlagged(e.target.checked)}
          />{' '}
          Show flagged runs
        </label>
      </div>
      {state.kind === 'loading' && <p role="status">Loading the runs…</p>}
      {state.kind === 'error' && <p className="output-panel__problem">{state.message}</p>}
      {state.kind === 'ready' && state.runs.length === 0 && (
        <p>
          {showFlagged
            ? 'No runs yet. Start with a manual run: copy a prompt into any model and paste its answer.'
            : 'No runs to show. Start with a manual run, or tick "Show flagged runs" to see the runs flagged as entered by mistake.'}
        </p>
      )}
      {state.kind === 'ready' && state.runs.length > 0 && (
        <table>
          <thead>
            <tr>
              <th scope="col">Compare</th>
              <th scope="col">Saved</th>
              <th scope="col">Prompt</th>
              <th scope="col">Target</th>
              <th scope="col">Mode</th>
              <th scope="col">Status</th>
              <th scope="col">Output</th>
              <th scope="col">Mistake?</th>
            </tr>
          </thead>
          <tbody>
            {state.runs.map((run) => (
              <RunRow
                key={run.id}
                run={run}
                designed={designed}
                picked={run.outputId !== null && picked.includes(run.outputId)}
                onPick={toggle}
                onFlag={(flag) => setFlag(run.id, flag)}
              />
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
