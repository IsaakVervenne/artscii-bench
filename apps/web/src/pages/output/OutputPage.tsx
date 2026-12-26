import { useEffect, useState } from 'react';
import {
  FAKE_HOST_PREFIX,
  outputApiPath,
  type OutputDetail,
  type RunFlag,
} from '@artscii/shared/runs';
import { errorText, getJson, SERVER_DOWN } from '../../api.ts';
import { OutputFrame } from '../../components/OutputFrame.tsx';
import { Id } from '../../components/Id.tsx';
import { flagsText, formatBytes, formatTime, shortHash, solidBackingText } from '../../format.ts';
import { exportHref, homeHref } from '../../routes.ts';
import { flagText, RunFlagControl } from './RunFlagControl.tsx';
import { RunHistory } from './RunHistory.tsx';
import { TurnMetrics } from './TurnMetrics.tsx';
import './OutputPage.css';

/**
 * The banner of a flagged run. The fake runner flags every run it makes so it never counts; such a
 * run was not entered by mistake, so the banner says what it is instead.
 */
function flagNote(hostId: string, flag: RunFlag): string {
  return hostId.startsWith(FAKE_HOST_PREFIX)
    ? "A fake launcher run (ARTSCII_FAKE_LAUNCHER) with a canned answer, not a model's"
    : flagText(flag);
}

type Loaded =
  | { kind: 'loading' }
  | { kind: 'ready'; output: OutputDetail }
  | { kind: 'error'; message: string };

function isOutputDetail(body: unknown): body is OutputDetail {
  return (
    typeof body === 'object' && body !== null && typeof (body as OutputDetail).sha256 === 'string'
  );
}

/**
 * One output: the piece in the sandboxed iframe and what produced it. `withHistory` adds the run's rounds and the
 * follow-up box under it, for the single view; side by side, the panels stay as they are.
 */
export function OutputPanel({
  outputId,
  withHistory = false,
}: {
  outputId: string;
  withHistory?: boolean;
}) {
  const [state, setState] = useState<Loaded>({ kind: 'loading' });

  useEffect(() => {
    // No reset to loading here: the page keys each panel by its id, so the id never changes in place.
    const abort = new AbortController();
    getJson(outputApiPath(outputId), abort.signal)
      .then((res) => {
        if (res.ok && isOutputDetail(res.body)) setState({ kind: 'ready', output: res.body });
        else
          setState({
            kind: 'error',
            message: errorText(res, 'This output could not be loaded. Open it from the run list.'),
          });
      })
      .catch(() => {
        if (!abort.signal.aborted) setState({ kind: 'error', message: SERVER_DOWN });
      });
    return () => abort.abort();
  }, [outputId]);

  if (state.kind !== 'ready') {
    return (
      <section className="output-panel">
        <p role="status" className={state.kind === 'error' ? 'output-panel__problem' : ''}>
          {state.kind === 'loading' ? 'Loading the output…' : state.message}
        </p>
      </section>
    );
  }

  const o = state.output;
  return (
    <>
      <section className="output-panel">
        {o.runFlag && (
          <p className="output-panel__flagged" role="note">
            {flagNote(o.target.hostId, o.runFlag)}. This output does not count in scores or stats.
          </p>
        )}
        <OutputFrame
          outputId={o.id}
          title={`${o.promptLabel} by ${o.target.model}`}
          caption={
            <>
              <Id>{o.promptLabel}</Id> by <Id>{o.target.model}</Id>
            </>
          }
        />
        <div className="output-panel__specs">
          <dl className="output-panel__meta">
            <div className="output-panel__field">
              <dt>Prompt</dt>
              <dd title={`prompt sha256 ${o.promptSha256}`}>
                <Id>{o.promptLabel}</Id> ({o.promptTitle})
              </dd>
            </div>
            <div className="output-panel__field output-panel__field--id">
              <dt>Target</dt>
              <dd>
                <Id>{o.target.model}</Id> · {o.target.family} · host <Id>{o.target.hostId}</Id>
              </dd>
            </div>
            <div className="output-panel__field">
              <dt>Mode</dt>
              <dd>{flagsText(o.mode, o.webAllowed, o.subagentsAllowed)}</dd>
            </div>
            <div className="output-panel__field" data-solid-backing={String(o.solidBackingAllowed)}>
              <dt>Solid backing</dt>
              <dd>{solidBackingText(o.solidBackingAllowed)}</dd>
            </div>
            <div className="output-panel__field">
              <dt>Output</dt>
              <dd>
                round {o.round}, {o.source}, extraction {o.extraction}
              </dd>
            </div>
            <div className="output-panel__field">
              <dt>Size</dt>
              <dd>
                {formatBytes(o.bytes)} ({o.bytes.toLocaleString('en')} bytes)
              </dd>
            </div>
            <div className="output-panel__field">
              <dt>sha256</dt>
              <dd>
                <code title={o.sha256}>{shortHash(o.sha256)}…</code>
              </dd>
            </div>
            <div className="output-panel__field">
              <dt>Composed</dt>
              <dd>
                <code title={o.composedSha256}>{shortHash(o.composedSha256)}…</code>
              </dd>
            </div>
            <div className="output-panel__field">
              <dt>Saved</dt>
              <dd>{formatTime(o.createdAt)}</dd>
            </div>
            <div className="output-panel__field">
              <dt>Export</dt>
              <dd>
                <a href={exportHref(o.id)}>GIF, MP4 and 9:16 clips</a>
              </dd>
            </div>
            {o.target.hostKind === 'manual' && (
              <div className="output-panel__field">
                <dt>Mistake?</dt>
                <dd>
                  <RunFlagControl
                    runId={o.runId}
                    hostKind={o.target.hostKind}
                    flag={o.runFlag}
                    onChange={(runFlag) => setState({ kind: 'ready', output: { ...o, runFlag } })}
                  />
                </dd>
              </div>
            )}
            {o.warnings.length > 0 && (
              <div className="output-panel__field">
                <dt>Warnings</dt>
                <dd>{o.warnings.join(' ')}</dd>
              </div>
            )}
          </dl>
          <TurnMetrics outputId={o.id} />
        </div>
      </section>
      {withHistory && <RunHistory output={o} />}
    </>
  );
}

/** One output, or up to four side by side. */
export function OutputPage({ ids }: { ids: string[] }) {
  return (
    <div className="output-page">
      <p>
        <a href={homeHref}>← All runs</a>
      </p>
      <div className={ids.length > 1 ? 'output-page__grid' : 'output-page__single'}>
        {ids.map((id) => (
          <OutputPanel key={id} outputId={id} withHistory={ids.length === 1} />
        ))}
      </div>
    </div>
  );
}
