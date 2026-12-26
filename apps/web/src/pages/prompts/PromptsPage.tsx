// The Prompts page: every released prompt version, and one version's composed text per variant. Read-only:
// releasing stays in git (`npm run prompts:release`). Prompt text is always a React text node in a <pre>, never
// HTML: a prompt asks for HTML and may quote tags, and they must read as the model reads them.
import { Fragment, useEffect, useState } from 'react';
import {
  PROMPT_LIBRARY_PATH,
  promptLibraryVersionPath,
  type LibraryVariant,
  type LibraryVersion,
  type LibraryVersionDetail,
  type RunsByMode,
} from '@artscii/shared/prompt-library';
import { MODES, type Mode } from '@artscii/shared/prompts';
import { DEFAULT_RESULTS_ROUND } from '@artscii/shared/results';
import { errorText, getJson, SERVER_DOWN } from '../../api.ts';
import { Id } from '../../components/Id.tsx';
import { formatTime } from '../../format.ts';
import { promptsHref, promptVersionHref, resultsViewHref } from '../../routes.ts';
import './PromptsPage.css';

type Loaded<T> =
  { kind: 'ready'; path: string; data: T } | { kind: 'error'; path: string; message: string };

/** One GET, tagged with its path, so a new path shows "loading" until its own answer arrives. */
function useApi<T>(
  path: string,
  isData: (body: unknown) => body is T,
  failText: string,
): { kind: 'loading' } | Loaded<T> {
  const [loaded, setLoaded] = useState<Loaded<T> | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    getJson(path, abort.signal)
      .then((res) => {
        if (res.ok && isData(res.body)) setLoaded({ kind: 'ready', path, data: res.body });
        else setLoaded({ kind: 'error', path, message: errorText(res, failText) });
      })
      .catch(() => {
        if (!abort.signal.aborted) setLoaded({ kind: 'error', path, message: SERVER_DOWN });
      });
    return () => abort.abort();
  }, [path, isData, failText]);
  return loaded?.path === path ? loaded : { kind: 'loading' };
}

function isVersionList(body: unknown): body is LibraryVersion[] {
  return Array.isArray(body);
}

function isVersionDetail(body: unknown): body is LibraryVersionDetail {
  return (
    typeof body === 'object' &&
    body !== null &&
    Array.isArray((body as LibraryVersionDetail).variants)
  );
}

const MODE_TEXT: Record<Mode, string> = { agentic: 'agentic', 'one-shot': 'one-shot' };

/** The results page narrowed to one prompt version in one mode. */
export function versionResultsHref(label: string, mode: Mode): string {
  return resultsViewHref({ mode, round: DEFAULT_RESULTS_ROUND, only: label });
}

/** "3 agentic · 1 one-shot", each a link to that mode's results; a mode without runs is no link. */
export function RunCounts({ label, runs }: { label: string; runs: RunsByMode }) {
  return (
    <span className="prompts__runs">
      {MODES.map((mode, i) => (
        <span key={mode}>
          {i > 0 && ' · '}
          {runs[mode] > 0 ? (
            <a href={versionResultsHref(label, mode)}>{`${runs[mode]} ${MODE_TEXT[mode]}`}</a>
          ) : (
            `0 ${MODE_TEXT[mode]}`
          )}
        </span>
      ))}
    </span>
  );
}

/** The list without its data loading, so a test can render it. */
export function PromptList({ versions }: { versions: readonly LibraryVersion[] }) {
  if (versions.length === 0) {
    return (
      <p>
        No prompt version is released yet. Release one with{' '}
        <code>npm run prompts:release -- &lt;slug&gt;@v&lt;N&gt;</code> and restart the server.
      </p>
    );
  }
  return (
    <div className="prompts__scroll">
      <table className="prompts__table">
        <caption>Released prompt versions</caption>
        <thead>
          <tr>
            <th scope="col">Prompt</th>
            <th scope="col">Title</th>
            <th scope="col">Tier</th>
            <th scope="col">Preamble</th>
            <th scope="col">Released</th>
            <th scope="col">Runs</th>
          </tr>
        </thead>
        <tbody>
          {versions.map((v) => (
            <tr key={v.label}>
              <th scope="row">
                <a href={promptVersionHref(v.label)}>
                  <Id>{v.label}</Id>
                </a>
              </th>
              <td>{v.title}</td>
              <td>{v.tier}</td>
              <td className="prompts__num">{`v${v.preambleVersion}`}</td>
              <td className="prompts__num">{formatTime(v.releasedAt)}</td>
              <td className="prompts__num">
                <RunCounts label={v.label} runs={v.runs} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function PromptsPage() {
  const state = useApi(
    PROMPT_LIBRARY_PATH,
    isVersionList,
    'The prompts could not be loaded. Reload the page.',
  );
  return (
    <section className="prompts">
      <h2>Prompts</h2>
      <p className="prompts__intro">
        Every released benchmark prompt version, with the finished runs that used it. Open one to
        read the exact text a model gets. New versions are released in git; drafts do not show here.
      </p>
      {state.kind === 'loading' && <p role="status">Loading the prompts…</p>}
      {state.kind === 'error' && <p className="prompts__problem">{state.message}</p>}
      {state.kind === 'ready' && <PromptList versions={state.data} />}
    </section>
  );
}

/** The variant the URL names, else the run settings' default, else the first. */
export function pickVariant(
  variants: readonly LibraryVariant[],
  key: string | null,
): LibraryVariant | undefined {
  return variants.find((v) => v.key === key) ?? variants.find((v) => v.isDefault) ?? variants[0];
}

/**
 * A variant's lock key with a break chance after each slash: on preamble v2 a key is 46 characters
 * ("agentic/web-on/subagents-off/solid-backing-off"), wider than a phone, and a break between two options reads
 * better than one inside a word.
 */
function VariantKey({ value }: { value: string }) {
  const parts = value.split('/');
  return parts.map((part, i) => (
    <Fragment key={i}>
      {part}
      {i < parts.length - 1 && (
        <>
          /<wbr />
        </>
      )}
    </Fragment>
  ));
}

function runsText(n: number): string {
  return `${n} finished run${n === 1 ? '' : 's'}`;
}

function CopyText({ text }: { text: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copy = () => {
    // The clipboard API needs a secure context (loopback or https); elsewhere it is missing.
    const write = navigator.clipboard?.writeText(text);
    if (!write) return setState('failed');
    write.then(
      () => setState('copied'),
      () => setState('failed'),
    );
  };
  return (
    <span className="prompts__copy">
      <button type="button" onClick={copy}>
        Copy text
      </button>{' '}
      <span role="status">
        {state === 'copied' && 'Copied.'}
        {state === 'failed' && 'The browser refused; select the text below and copy it.'}
      </span>
    </span>
  );
}

// Under the title, so the title stays the page's first child (the designed themes mark it there).
function BackLink() {
  return (
    <p className="prompts__back">
      <a href={promptsHref}>All prompts</a>
    </p>
  );
}

/** One version without its data loading, so a test can render it. */
export function PromptVersionView({
  detail,
  variantKey,
}: {
  detail: LibraryVersionDetail;
  variantKey: string | null;
}) {
  const variant = pickVariant(detail.variants, variantKey);
  const required = Object.entries(detail.checks)
    .filter(([, expectation]) => expectation === 'required')
    .map(([id]) => id);
  return (
    <>
      <h2>
        <Id>{detail.label}</Id> <span className="prompts__title">{detail.title}</span>
      </h2>
      <BackLink />
      <dl className="prompts__facts">
        <div>
          <dt>Tier</dt>
          <dd>{detail.tier}</dd>
        </div>
        <div>
          <dt>Preamble</dt>
          <dd>{`v${detail.preambleVersion}`}</dd>
        </div>
        <div>
          <dt>Released</dt>
          <dd className="prompts__num">{formatTime(detail.releasedAt)}</dd>
        </div>
        <div>
          <dt>Loop</dt>
          <dd>{detail.params.duration_s === null ? 'none' : `${detail.params.duration_s} s`}</dd>
        </div>
        <div>
          <dt>Size limit</dt>
          <dd className="prompts__num">{`${detail.params.size_limit_kb} KB`}</dd>
        </div>
        <div>
          <dt>Viewports</dt>
          <dd className="prompts__num">{detail.params.viewports.join(', ')}</dd>
        </div>
        <div>
          <dt>Required checks</dt>
          <dd>{required.length > 0 ? required.join(', ') : 'none'}</dd>
        </div>
        <div>
          <dt>Runs</dt>
          <dd>
            <RunCounts label={detail.label} runs={detail.runs} />
          </dd>
        </div>
        <div className="prompts__wide">
          <dt>File SHA-256</dt>
          <dd>
            <code className="prompts__hash">{detail.sha256}</code>
          </dd>
        </div>
      </dl>

      {detail.unmatchedRuns > 0 && (
        <p className="prompts__problem">
          {`${runsText(detail.unmatchedRuns)} of this version recorded a composed hash that no ` +
            'variant below has, so they were sent a different text. Compare their run pages ' +
            'before you count them together.'}
        </p>
      )}

      <section aria-labelledby="prompts-composed" className="prompts__composed">
        <h3 id="prompts-composed">Composed text</h3>
        <p className="prompts__hint">
          What a model gets: the preamble&rsquo;s rules, the mode&rsquo;s block, the web and
          subagent lines, then the prompt. Each combination of run options is one variant with its
          own hash, the one a run records.
        </p>
        <nav aria-label="Variants">
          <ul className="prompts__variants">
            {detail.variants.map((v) => (
              <li key={v.key}>
                {/* No Id here: a link's underline does not reach into an inline block. The key
                    breaks only after a slash (VariantKey). */}
                <a
                  href={promptVersionHref(detail.label, v.key)}
                  aria-current={v === variant ? 'true' : undefined}
                >
                  <VariantKey value={v.key} />
                </a>
                <span className="prompts__variant-meta">
                  {`${v.isDefault ? 'default · ' : ''}${runsText(v.runs)}`}
                </span>
              </li>
            ))}
          </ul>
        </nav>
        {variant && (
          <div className="prompts__variant">
            <dl className="prompts__facts">
              <div className="prompts__wide">
                <dt>Variant</dt>
                <dd>
                  <Id>
                    <VariantKey value={variant.key} />
                  </Id>
                </dd>
              </div>
              <div>
                <dt>Runs</dt>
                <dd className="prompts__num">
                  {variant.runs > 0 ? (
                    <a href={versionResultsHref(detail.label, variant.mode)}>
                      {runsText(variant.runs)}
                    </a>
                  ) : (
                    runsText(0)
                  )}
                </dd>
              </div>
              <div className="prompts__wide">
                <dt>Composed SHA-256</dt>
                <dd>
                  <code className="prompts__hash">{variant.sha256}</code>
                </dd>
              </div>
            </dl>
            {/* A new key per variant, so a "Copied." never stays next to another text. */}
            <CopyText key={variant.key} text={variant.text} />
            <pre className="prompts__text" aria-label={`Composed text of ${variant.key}`}>
              {variant.text}
            </pre>
          </div>
        )}
      </section>
    </>
  );
}

export function PromptVersionPage({ label, variant }: { label: string; variant: string | null }) {
  const state = useApi(
    promptLibraryVersionPath(label),
    isVersionDetail,
    'This prompt version could not be loaded. Reload the page.',
  );
  return (
    <section className="prompts">
      {state.kind !== 'ready' && (
        <>
          <h2>
            <Id>{label}</Id>
          </h2>
          <BackLink />
        </>
      )}
      {state.kind === 'loading' && <p role="status">Loading the prompt…</p>}
      {state.kind === 'error' && <p className="prompts__problem">{state.message}</p>}
      {state.kind === 'ready' && <PromptVersionView detail={state.data} variantKey={variant} />}
    </section>
  );
}
