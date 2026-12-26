import { useEffect, useMemo, useState } from 'react';
import { MODES, type Mode } from '@artscii/shared/prompts';
import {
  RESULTS_PATH,
  cellKey,
  targetEffortSuffix,
  type Results,
  type ResultsCell,
  type ResultsTarget,
} from '@artscii/shared/results';
import { errorText, getJson, SERVER_DOWN } from '../../api.ts';
import { formatTime } from '../../format.ts';
import { Id, NBSP } from '../../components/Id.tsx';
import { useDesignedTheme } from '../../themes/layout.ts';
import {
  MAX_COMPARED_OUTPUTS,
  newRunHref,
  outputsHref,
  promptVersionHref,
  resultsViewHref,
  scoringHref,
  type ResultsCellRef,
  type ResultsFilter,
} from '../../routes.ts';
import { MIN_CHART_WIDTH, ResultsChart, useChartFillWidth } from './ResultsChart.tsx';
import { formatMean, seriesColor } from './format.ts';
import './ResultsPage.css';

// Tagged with the API path it answers, so a filter change shows "loading" until its own answer arrives.
type Loaded =
  | { kind: 'ready'; path: string; results: Results }
  | { kind: 'error'; path: string; message: string };

function isResults(body: unknown): body is Results {
  return (
    typeof body === 'object' &&
    body !== null &&
    Array.isArray((body as Results).cells) &&
    Array.isArray((body as Results).targets)
  );
}

export function resultsApiPath(filter: ResultsFilter): string {
  return `${RESULTS_PATH}?mode=${filter.mode}&round=${filter.round}`;
}

/**
 * The results of one prompt version only, for the Prompts page's links. The API answers every prompt; the
 * page keeps that prompt's row and cells, so the targets, the chart and the table follow from them.
 */
export function onlyPrompt(results: Results, label: string | undefined): Results {
  if (!label) return results;
  return {
    ...results,
    prompts: results.prompts.filter((p) => p.label === label),
    cells: results.cells.filter((c) => c.prompt === label),
  };
}

/** "1 output" / "3 outputs". */
export function outputCount(n: number): string {
  return `${n} output${n === 1 ? '' : 's'}`;
}

/**
 * In a designed theme the label is an id and a no-break space precedes the separator, so a wrapped name never
 * starts with the dot. Plain gets one string, as before themes.
 */
function TargetName({ target }: { target: ResultsTarget }) {
  // The effort is part of the name: two efforts of one model are two targets, never one pooled mean.
  const effort = targetEffortSuffix(target).replace(/^ /, NBSP);
  if (!useDesignedTheme()) return `${target.label} · ${target.family}${targetEffortSuffix(target)}`;
  return (
    <>
      <Id>{target.label}</Id>
      {`${NBSP}· ${target.family}${effort}`}
    </>
  );
}

export interface ResultsPageProps {
  filter: ResultsFilter;
  cell: ResultsCellRef | null;
}

/**
 * The user's mean overall score per prompt version and target, as a table and a bar chart, for one mode and
 * round. Not blind: it names the targets, so it is a page for after scoring, not during it. Every bar and every table cell leads to the
 * outputs behind the number.
 */
export function ResultsPage({ filter, cell }: ResultsPageProps) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const apiPath = resultsApiPath(filter);
  const state = loaded?.path === apiPath ? loaded : { kind: 'loading' as const };

  useEffect(() => {
    const abort = new AbortController();
    getJson(apiPath, abort.signal)
      .then((res) => {
        if (res.ok && isResults(res.body))
          setLoaded({ kind: 'ready', path: apiPath, results: res.body });
        else
          setLoaded({
            kind: 'error',
            path: apiPath,
            message: errorText(res, 'The results could not be loaded. Reload the page.'),
          });
      })
      .catch(() => {
        if (!abort.signal.aborted)
          setLoaded({ kind: 'error', path: apiPath, message: SERVER_DOWN });
      });
    return () => abort.abort();
  }, [apiPath]);

  return (
    <section className="results">
      <h2>Results</h2>
      <Filters filter={filter} rounds={state.kind === 'ready' ? state.results.rounds : [0]} />
      {state.kind === 'loading' && <p role="status">Loading the results…</p>}
      {state.kind === 'error' && <p className="results__problem">{state.message}</p>}
      {filter.only && <OnlyPrompt filter={filter} label={filter.only} />}
      {state.kind === 'ready' && (
        <ResultsView results={onlyPrompt(state.results, filter.only)} filter={filter} cell={cell} />
      )}
    </section>
  );
}

function OnlyPrompt({ filter, label }: { filter: ResultsFilter; label: string }) {
  const every = { mode: filter.mode, round: filter.round };
  return (
    <p className="results__only">
      Only <Id>{label}</Id>. <a href={resultsViewHref(every)}>Show every prompt</a> ·{' '}
      <a href={promptVersionHref(label)}>Its prompt text</a>
    </p>
  );
}

function Filters({ filter, rounds }: { filter: ResultsFilter; rounds: number[] }) {
  // The current round stays selectable even when it has no outputs, so the select shows what the URL says.
  const roundOptions = rounds.includes(filter.round)
    ? rounds
    : [...rounds, filter.round].sort((a, b) => a - b);
  const go = (next: ResultsFilter) => {
    window.location.hash = resultsViewHref(next);
  };
  return (
    <div className="results__filters">
      <label>
        Mode{' '}
        <select
          value={filter.mode}
          onChange={(e) => go({ ...filter, mode: e.target.value as Mode })}
        >
          {MODES.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </select>
      </label>
      <label>
        Round{' '}
        <select
          value={filter.round}
          onChange={(e) => go({ ...filter, round: Number(e.target.value) })}
        >
          {roundOptions.map((r) => (
            <option key={r} value={r}>
              {r === 0 ? '0 (first answer)' : r}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

function ResultsView({
  results,
  filter,
  cell,
}: {
  results: Results;
  filter: ResultsFilter;
  cell: ResultsCellRef | null;
}) {
  const cells = useMemo(
    () => new Map(results.cells.map((c) => [cellKey(c.prompt, c.targetId), c])),
    [results],
  );
  const slotOf = useMemo(() => new Map(results.targets.map((t, i) => [t.id, i])), [results]);
  const shown = results.targets.filter((t) => results.cells.some((c) => c.targetId === t.id));
  const prompts = results.prompts.map((p) => p.label);
  const [chartBox, setChartBox] = useState<HTMLDivElement | null>(null);
  const fillWidth = useChartFillWidth(chartBox);

  if (results.cells.length === 0) {
    return (
      <p>
        No outputs{' '}
        {filter.only && (
          <>
            for <Id>{filter.only}</Id>{' '}
          </>
        )}
        in {filter.mode} mode, round {filter.round}. Pick another mode or round, or add outputs with
        a <a href={newRunHref}>manual run</a>.
      </p>
    );
  }

  const scored = results.cells.reduce((sum, c) => sum + c.n, 0);
  const outputs = results.cells.reduce((sum, c) => sum + c.outputs.length, 0);

  return (
    <>
      <p className="results__summary">
        Your overall scores, 0 to 100, rubric{' '}
        {results.rubricVersion === null ? '(none released)' : `v${results.rubricVersion}`}: {scored}{' '}
        of {outputCount(outputs)} scored.{' '}
        {scored < outputs && <a href={scoringHref}>Score the rest blind</a>}
      </p>

      <figure className="results__chart">
        <figcaption>Mean score per prompt version. Pick a bar to see its outputs.</figcaption>
        {shown.length >= 2 ? (
          <ul className="results__legend" aria-label="Targets">
            {shown.map((t) => (
              <li key={t.id}>
                <span
                  className="results__swatch"
                  style={{ background: seriesColor(slotOf.get(t.id) ?? -1) }}
                  aria-hidden="true"
                />
                <TargetName target={t} />
              </li>
            ))}
          </ul>
        ) : (
          <p className="results__legend">{shown[0] && <TargetName target={shown[0]} />}</p>
        )}
        <div className="results__chart-scroll" ref={setChartBox}>
          <ResultsChart
            minWidth={fillWidth ?? MIN_CHART_WIDTH}
            filter={filter}
            prompts={prompts}
            targets={shown}
            slotOf={slotOf}
            cells={cells}
            selected={cell}
          />
        </div>
      </figure>

      {cell && (
        <CellOutputs
          cell={cells.get(cellKey(cell.prompt, cell.targetId))}
          target={results.targets.find((t) => t.id === cell.targetId)}
          prompt={cell.prompt}
          filter={filter}
        />
      )}

      {/* Scrolls on its own in the designed themes, where target ids do not break (themes/wide.css). */}
      <div className="results__table-scroll">
        <table className="results__table">
          <caption>Mean and n (scored outputs) per prompt version and target</caption>
          <thead>
            <tr>
              <th scope="col">Prompt</th>
              {shown.map((t) => (
                <th scope="col" key={t.id}>
                  <TargetName target={t} />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {results.prompts.map((p) => (
              <tr key={p.label}>
                <th scope="row">
                  <Id>{p.label}</Id>
                  <span className="results__tier"> {p.tier}</span>
                </th>
                {shown.map((t) => {
                  const c = cells.get(cellKey(p.label, t.id));
                  return (
                    <td key={t.id}>
                      {c ? (
                        <a href={resultsViewHref(filter, { prompt: p.label, targetId: t.id })}>
                          {cellText(c)}
                        </a>
                      ) : (
                        '—'
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

export function cellText(cell: ResultsCell): string {
  if (cell.mean === null) return `not scored (${outputCount(cell.outputs.length)})`;
  return `${formatMean(cell.mean)} · n=${cell.n}`;
}

function CellOutputs({
  cell,
  target,
  prompt,
  filter,
}: {
  cell: ResultsCell | undefined;
  target: ResultsTarget | undefined;
  prompt: string;
  filter: ResultsFilter;
}) {
  const close = resultsViewHref(filter);
  if (!cell || !target) {
    return (
      <section className="results__outputs" aria-label="Outputs">
        <p>
          No outputs for {prompt} in {filter.mode} mode, round {filter.round}.{' '}
          <a href={close}>Close</a>
        </p>
      </section>
    );
  }
  const ids = cell.outputs.map((o) => o.id);
  return (
    <section className="results__outputs" aria-label="Outputs">
      <h3>
        <Id>{prompt}</Id> · <Id>{target.label}</Id>
        {targetEffortSuffix(target)}
      </h3>
      <p>
        {cell.mean === null
          ? `Not scored yet: ${outputCount(ids.length)}.`
          : `Mean ${formatMean(cell.mean)} from ${cell.n} of ${outputCount(ids.length)}.`}{' '}
        {ids.length >= 2 && ids.length <= MAX_COMPARED_OUTPUTS && (
          <>
            <a href={outputsHref(ids)}>Compare all side by side</a>{' '}
          </>
        )}
        <a href={close}>Close</a>
      </p>
      <ol>
        {cell.outputs.map((o) => (
          <li key={o.id}>
            <a href={outputsHref([o.id])}>Output {o.id}</a> · saved {formatTime(o.createdAt)} ·{' '}
            {o.overall === null ? 'not scored' : `score ${formatMean(o.overall)}`}
          </li>
        ))}
      </ol>
    </section>
  );
}
