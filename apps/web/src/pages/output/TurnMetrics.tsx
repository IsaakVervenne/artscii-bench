import { useEffect, useState } from 'react';
import { effortText, finishedLateText } from '@artscii/shared/batches';
import { shortHostConfigHash, type HostConfig } from '@artscii/shared/host-config';
import {
  optionsDiffer,
  outputMetricsApiPath,
  type ToolCounts,
  type TurnLimit,
  type TurnMetricsView,
  type TurnTokens,
} from '@artscii/shared/metrics';
import { errorText, getJson, SERVER_DOWN } from '../../api.ts';
import { formatTime } from '../../format.ts';
import { Id, NBSP, useJoinSpace } from '../../components/Id.tsx';
import { useDesignedTheme } from '../../themes/layout.ts';
import './TurnMetrics.css';

type Loaded =
  | { kind: 'loading' }
  | { kind: 'ready'; metrics: TurnMetricsView }
  | { kind: 'error'; message: string };

const NOT_RECORDED = 'not recorded';

/**
 * "850 ms", "9.9 s", "2 min 05 s". `sp` joins each number to its unit: a no-break space in a designed theme,
 * so a number never wraps away from its unit in the narrow readout (components/Id.tsx).
 */
export function formatDuration(ms: number, sp: string = NBSP): string {
  if (ms < 1000) return `${Math.round(ms)}${sp}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1).replace(/\.0$/, '')}${sp}s`;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}${sp}min ${String(s % 60).padStart(2, '0')}${sp}s`;
}

const span = (from: string | null, to: string | null): number | null =>
  from && to ? Math.max(0, Date.parse(to) - Date.parse(from)) : null;

const count = (n: number | null) => (n === null ? '?' : n.toLocaleString('en'));

function tokensText(t: TurnTokens): string {
  const parts = [
    `${count(t.inputTokens)} in (${count(t.cachedInputTokens)} cached, ${count(t.cacheCreationTokens)} cache write)`,
    `${count(t.outputTokens)} out`,
    `${count(t.reasoningTokens)} reasoning`,
  ];
  const status = t.usageStatus && t.usageStatus !== 'complete' ? `; usage ${t.usageStatus}` : '';
  return `${parts.join(' · ')}${status}`;
}

const KIND_LABELS: Record<string, string> = {
  command_execution: 'shell',
  file_change: 'file edit',
  web_search: 'web search',
  file_search: 'file search',
  subagent: 'subagent',
};

interface ToolsParts {
  total: number;
  list: (readonly [string, number])[];
  more: boolean;
  failed: number;
}

function toolsParts(c: ToolCounts): ToolsParts {
  const named = Object.entries(c.byKind)
    .filter(([kind]) => kind !== 'dynamic_tool')
    .map(([kind, n]) => [KIND_LABELS[kind] ?? kind, n] as const);
  const tools = Object.entries(c.byTool);
  const list = [...named, ...tools]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 8);
  return {
    total: c.total,
    list,
    more: named.length + tools.length > list.length,
    failed: c.failed,
  };
}

const callsHead = (total: number) => `${total} ${total === 1 ? 'call' : 'calls'}: `;
const toolsTail = (p: ToolsParts) =>
  `${p.more ? ', …' : ''}${p.failed ? `; ${p.failed} failed` : ''}`;

function toolsText(c: ToolCounts): string {
  if (c.total === 0) return 'no tool calls';
  const p = toolsParts(c);
  return `${callsHead(p.total)}${p.list.map(([name, n]) => `${name} ${n}`).join(', ')}${toolsTail(p)}`;
}

/**
 * The tool list. Tool names such as `mcp__t3-code__delegate_task` are ids: a designed theme wraps each in `Id`
 * so a name never breaks at a hyphen in the narrow readout, and its count stays beside it. Plain gets the same single string as before themes.
 */
function ToolsText({ counts }: { counts: ToolCounts }) {
  const designed = useDesignedTheme();
  if (!designed || counts.total === 0) return toolsText(counts);
  const p = toolsParts(counts);
  return (
    <>
      {callsHead(p.total)}
      {p.list.map(([name, n], i) => (
        <span key={name}>
          {i > 0 ? ', ' : ''}
          <Id>{`${name}${NBSP}${n}`}</Id>
        </span>
      ))}
      {toolsTail(p)}
    </>
  );
}

function windowText(
  label: string,
  before: TurnLimit['fiveHour'],
  after: TurnLimit['fiveHour'],
  alone: boolean,
  sp: string,
) {
  if (!before && !after) return null;
  const b = before ? `${before.usedPercent}${sp}%` : '?';
  const a = after ? `${after.usedPercent}${sp}%` : '?';
  const delta =
    alone && before && after
      ? ` (${after.usedPercent - before.usedPercent >= 0 ? '+' : ''}${after.usedPercent - before.usedPercent})`
      : '';
  // In a designed theme hard spaces round the arrow, so the readout never breaks between before and after.
  return `${label} ${b}${sp}→${sp}${a}${delta}`;
}

function limitsText(m: TurnMetricsView, sp: string): string {
  const { limitBefore: before, limitAfter: after } = m;
  if (!before && !after) return NOT_RECORDED;
  const unavailable = before?.unavailable ?? after?.unavailable;
  const alone = m.ranAloneOnAccount === true;
  const windows = [
    windowText(`5${sp}h`, before?.fiveHour ?? null, after?.fiveHour ?? null, alone, sp),
    windowText('week', before?.week ?? null, after?.week ?? null, alone, sp),
  ].filter(Boolean);
  if (windows.length === 0) return `not available (${unavailable ?? 'no usage windows'})`;
  // Plan section 8.2: a change is this turn's only when no other turn ran on the account meanwhile.
  const shared = m.ranAloneOnAccount === false ? '; other turns ran on this account meanwhile' : '';
  return `${windows.join(', ')}${shared}`;
}

function usedText(used: boolean | null, allowed: boolean): string {
  if (used === null) return NOT_RECORDED;
  return `${used ? 'used' : 'not used'} (${allowed ? 'allowed' : 'off'} for this run)`;
}

/** What T3 recorded, in the words `effortText` uses for the asked options. */
function reportedText(options: Record<string, string> | null): string {
  if (options === null) return NOT_RECORDED;
  return Object.keys(options).length === 0 ? 'no option' : effortText(options);
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "3 instruction files, 12 skills": what the fingerprint holds, by kind. */
export function hostConfigSummary(c: HostConfig): string {
  if (c.entries.length === 0) return 'no global files';
  const n = (kinds: string[]) => c.entries.filter((e) => kinds.includes(e.kind)).length;
  const parts = [
    [n(['instructions', 'import']), 'instruction file', 'instruction files'],
    [n(['skill']), 'skill', 'skills'],
    [n(['agent']), 'agent', 'agents'],
  ] as const;
  return parts
    .filter(([count]) => count > 0)
    .map(([count, one, many]) => plural(count, one, many))
    .join(', ');
}

/**
 * The host's global agent config: the combined hash first, so two runs under another config differ at a
 * glance, then what it covers, and the files by name on demand. Names and hashes only; the runner never sends more.
 */
function HostConfigText({ config: c }: { config: HostConfig }) {
  const sp = useJoinSpace();
  return (
    <>
      <Id>
        <code>{shortHostConfigHash(c)}</code>
      </Id>
      {`${sp}· ${hostConfigSummary(c)}${c.truncated ? ' (partial: some files left out)' : ''}`}
      {c.entries.length > 0 && (
        <details className="turn-metrics__host-config">
          <summary>Files</summary>
          <ul>
            {c.entries.map((e) => (
              <li key={e.name}>
                <Id>{e.name}</Id> <code>{e.sha256.slice(0, 12)}</code>
                {e.files > 1 ? ` · ${e.files} files` : ''}
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

const HOST_CONFIG_TITLE =
  'SHA-256 over the names and hashes of the global instruction files and skills the provider could load on the ' +
  'T3 host when the turn was sent. Another value means another host config.';

/** The metrics of one turn, as a definition list next to the output's other facts. */
export function TurnMetricsList({ metrics: m }: { metrics: TurnMetricsView }) {
  const sp = useJoinSpace();
  const queued = span(m.requestedAt, m.startedAt);
  const ran = span(m.startedAt, m.completedAt);
  // An older server sends neither field; read that as unknown.
  const requested = m.requestedOptions ?? null;
  const reported = m.reportedOptions ?? null;
  const differ = optionsDiffer(requested, reported);
  return (
    <section className="turn-metrics" aria-label="Turn metrics">
      {m.subagentsWhileOff && (
        <p className="turn-metrics__flag" role="note">
          This turn used subagents although they were off for the run.
        </p>
      )}
      {differ.length > 0 && (
        <p className="turn-metrics__flag" role="note">
          T3 recorded other options than asked: {differ.join(', ')}.
        </p>
      )}
      {m.collectedLateAt && (
        <p className="turn-metrics__flag" role="note">
          {`This turn ${finishedLateText(m.wallMs ?? span(m.requestedAt, m.completedAt))}: the runner had given up on it, then collected its answer at ${formatTime(m.collectedLateAt)}.`}
        </p>
      )}
      <dl className="output-panel__meta">
        <div className="output-panel__field">
          <dt>Effort</dt>
          <dd title="The options the run was sent to T3 with">{effortText(requested)}</dd>
        </div>
        <div className="output-panel__field">
          <dt>Wall time</dt>
          <dd title="Measured by the runner, from start or send until the turn settled">
            {m.wallMs === null ? NOT_RECORDED : formatDuration(m.wallMs, sp)}
          </dd>
        </div>
        <div className="output-panel__field">
          <dt>T3 times</dt>
          <dd
            title={`requested ${m.requestedAt}, started ${m.startedAt ?? '?'}, completed ${m.completedAt ?? '?'}`}
          >
            {queued === null && ran === null
              ? NOT_RECORDED
              : `waited ${queued === null ? '?' : formatDuration(queued, sp)}, ran ${ran === null ? '?' : formatDuration(ran, sp)}`}
          </dd>
        </div>
        <div className="output-panel__field">
          <dt>Tokens</dt>
          <dd>{m.tokens ? tokensText(m.tokens) : NOT_RECORDED}</dd>
        </div>
        <div className="output-panel__field output-panel__field--tools">
          <dt>Tools</dt>
          <dd>{m.toolCounts ? <ToolsText counts={m.toolCounts} /> : NOT_RECORDED}</dd>
        </div>
        <div className="output-panel__field">
          <dt>Web</dt>
          <dd className={m.webWhileOff ? 'turn-metrics__warn' : undefined}>
            {usedText(m.webUsed, m.webAllowed)}
          </dd>
        </div>
        <div className="output-panel__field">
          <dt>Subagents</dt>
          <dd className={m.subagentsWhileOff ? 'turn-metrics__warn' : undefined}>
            {usedText(m.subagentsUsed, m.subagentsAllowed)}
          </dd>
        </div>
        <div className="output-panel__field">
          <dt>Limits</dt>
          <dd
            title={
              m.limitBefore?.checkedAt ? `cache checked ${m.limitBefore.checkedAt}` : undefined
            }
          >
            {limitsText(m, sp)}
          </dd>
        </div>
        <div className="output-panel__field output-panel__field--id">
          <dt>Reported model</dt>
          <dd title="What T3 reports; not proof of the model that answered">
            {m.reportedModel ? <Id>{m.reportedModel}</Id> : NOT_RECORDED}
          </dd>
        </div>
        <div className="output-panel__field">
          <dt>T3 options</dt>
          <dd
            className={differ.length > 0 ? 'turn-metrics__warn' : undefined}
            title="The model options T3 recorded for this turn; not proof of what the provider ran"
          >
            {reportedText(reported)}
          </dd>
        </div>
        <div className="output-panel__field output-panel__field--id output-panel__field--host-config">
          <dt>Host config</dt>
          <dd title={m.hostConfig ? `${HOST_CONFIG_TITLE} (${m.hostConfig.scheme})` : undefined}>
            {m.hostConfig ? <HostConfigText config={m.hostConfig} /> : NOT_RECORDED}
          </dd>
        </div>
      </dl>
    </section>
  );
}

function isMetrics(body: unknown): body is TurnMetricsView {
  return (
    typeof body === 'object' &&
    body !== null &&
    typeof (body as TurnMetricsView).turnId === 'string'
  );
}

/** Loads and shows the metrics of the turn behind an output. Manual turns have none, so they show nothing. */
export function TurnMetrics({ outputId }: { outputId: string }) {
  const [state, setState] = useState<Loaded>({ kind: 'loading' });

  useEffect(() => {
    const abort = new AbortController();
    getJson(outputMetricsApiPath(outputId), abort.signal)
      .then((res) => {
        if (res.ok && isMetrics(res.body)) setState({ kind: 'ready', metrics: res.body });
        else
          setState({
            kind: 'error',
            message: errorText(res, 'The turn metrics could not be loaded. Reload the page.'),
          });
      })
      .catch(() => {
        if (!abort.signal.aborted) setState({ kind: 'error', message: SERVER_DOWN });
      });
    return () => abort.abort();
  }, [outputId]);

  if (state.kind === 'loading') return null;
  if (state.kind === 'error') {
    return (
      <p role="status" className="output-panel__problem">
        {state.message}
      </p>
    );
  }
  if (state.metrics.hostKind === 'manual') return null;
  return <TurnMetricsList metrics={state.metrics} />;
}
