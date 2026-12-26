import { useEffect, useMemo, useState, type ChangeEvent, type FormEvent } from 'react';
import {
  MODES,
  PROMPTS_PATH,
  type ComposedPrompt,
  type Mode,
  type PromptSummary,
} from '@artscii/shared/prompts';
import {
  FAMILIES,
  MANUAL_RUNS_PATH,
  type CollectedVia,
  type Family,
  type ManualRunRequest,
  type ManualRunResponse,
} from '@artscii/shared/runs';
import { errorText, getJson, postJson, SERVER_DOWN } from '../../api.ts';
import { shortHash } from '../../format.ts';
import { homeHref, outputsHref } from '../../routes.ts';
import './ManualRunPage.css';

interface VersionOption {
  key: string;
  slug: string;
  version: number;
  label: string;
  title: string;
  /** Whether its preamble has the solid-backing rule. */
  solidBackingOption: boolean;
}

const PREFERRED = 'tulip-bloom';

function versionOptions(prompts: PromptSummary[]): VersionOption[] {
  return prompts.flatMap((p) =>
    p.versions.map((v) => ({
      key: v.label,
      slug: p.slug,
      version: v.version,
      label: v.label,
      title: v.title,
      solidBackingOption: v.solidBackingOption,
    })),
  );
}

function composedUrl(
  option: VersionOption,
  mode: Mode,
  web: boolean,
  subagents: boolean,
  solidBacking: boolean,
): string {
  const query = new URLSearchParams({
    mode,
    web: String(web),
    subagents: String(subagents),
    solidBacking: String(solidBacking),
  });
  return `${PROMPTS_PATH}/${option.slug}/versions/${option.version}/composed?${query}`;
}

function isComposed(body: unknown): body is ComposedPrompt {
  return (
    typeof body === 'object' && body !== null && typeof (body as ComposedPrompt).text === 'string'
  );
}

function isRunResponse(body: unknown): body is ManualRunResponse {
  const status = (body as ManualRunResponse | null)?.status;
  return status === 'done' || status === 'failed';
}

/** Decodes an uploaded file as strict UTF-8 and keeps a byte order mark, so the text is the file. */
async function readUtf8(file: File): Promise<string> {
  const bytes = await file.arrayBuffer();
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

type ComposedState =
  | { kind: 'loading' }
  | { kind: 'ready'; prompt: ComposedPrompt }
  | { kind: 'error'; message: string };

export function ManualRunPage() {
  const [options, setOptions] = useState<VersionOption[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState('');
  const [mode, setMode] = useState<Mode>('agentic');
  const [web, setWeb] = useState(true);
  const [subagents, setSubagents] = useState(false);
  const [solidBacking, setSolidBacking] = useState(false);
  // Each answer remembers the URL it belongs to, so a changed setting shows "loading" without a reset.
  const [fetched, setFetched] = useState<{ url: string; state: ComposedState } | null>(null);
  const [copied, setCopied] = useState<{ sha256: string; ok: boolean } | null>(null);
  const [model, setModel] = useState('');
  const [family, setFamily] = useState<Family | ''>('');
  const [answer, setAnswer] = useState('');
  const [collectedVia, setCollectedVia] = useState<CollectedVia>('paste');
  const [fileName, setFileName] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    const abort = new AbortController();
    getJson(PROMPTS_PATH, abort.signal)
      .then((res) => {
        if (!res.ok || !Array.isArray(res.body)) {
          setLoadError(errorText(res, 'The prompt list could not be loaded. Reload the page.'));
          return;
        }
        const list = versionOptions(res.body as PromptSummary[]);
        setOptions(list);
        const preferred = list.filter((o) => o.slug === PREFERRED).at(-1) ?? list[0];
        if (preferred) setSelected(preferred.key);
      })
      .catch(() => {
        if (!abort.signal.aborted) setLoadError(SERVER_DOWN);
      });
    return () => abort.abort();
  }, []);

  const option = useMemo(() => options?.find((o) => o.key === selected), [options, selected]);
  // One-shot mode uses no tools; the composer forces both flags off, and so does the form.
  const webAllowed = mode === 'agentic' && web;
  const subagentsAllowed = mode === 'agentic' && subagents;

  // Only a preamble with the rule reads the flag; for the others the box is off and disabled, as the text is.
  const solidBackingAllowed = option?.solidBackingOption === true && solidBacking;

  const url = option
    ? composedUrl(option, mode, webAllowed, subagentsAllowed, solidBackingAllowed)
    : null;
  const composed: ComposedState =
    fetched && fetched.url === url ? fetched.state : { kind: 'loading' };
  const copyState =
    composed.kind === 'ready' && copied?.sha256 === composed.prompt.sha256 ? copied : null;

  useEffect(() => {
    if (!url) return;
    const abort = new AbortController();
    getJson(url, abort.signal)
      .then((res) => {
        const state: ComposedState =
          res.ok && isComposed(res.body)
            ? { kind: 'ready', prompt: res.body }
            : {
                kind: 'error',
                message: errorText(res, 'The prompt could not be composed. Reload the page.'),
              };
        setFetched({ url, state });
      })
      .catch(() => {
        if (!abort.signal.aborted) {
          setFetched({ url, state: { kind: 'error', message: SERVER_DOWN } });
        }
      });
    return () => abort.abort();
  }, [url]);

  async function copyPrompt() {
    if (composed.kind !== 'ready') return;
    const { text, sha256 } = composed.prompt;
    try {
      await navigator.clipboard.writeText(text);
      setCopied({ sha256, ok: true });
    } catch {
      setCopied({ sha256, ok: false });
    }
  }

  async function onFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
      setAnswer(await readUtf8(file));
      setCollectedVia('upload');
      setFileName(file.name);
      setProblem(null);
    } catch {
      setProblem(`${file.name} is not UTF-8 text. Save the answer as UTF-8 and upload it again.`);
    }
  }

  const missing = [
    composed.kind !== 'ready' && 'the composed prompt',
    !model.trim() && 'the model name',
    !family && 'the family',
    !answer && 'the answer',
  ].filter(Boolean);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (composed.kind !== 'ready' || !option || !family || missing.length > 0) return;
    const request: ManualRunRequest = {
      slug: option.slug,
      version: option.version,
      mode,
      webAllowed: composed.prompt.webAllowed,
      subagentsAllowed: composed.prompt.subagentsAllowed,
      solidBackingAllowed: composed.prompt.solidBackingAllowed === true,
      composedSha256: composed.prompt.sha256,
      model: model.trim(),
      family,
      answer,
      collectedVia,
    };
    setSubmitting(true);
    setProblem(null);
    try {
      const res = await postJson(MANUAL_RUNS_PATH, request);
      if (res.ok && isRunResponse(res.body)) {
        if (res.body.status === 'done') {
          window.location.hash = outputsHref([res.body.outputId]);
          return;
        }
        setProblem(`The run was recorded as failed. ${res.body.message}`);
      } else {
        setProblem(errorText(res, 'The run could not be saved.'));
      }
    } catch {
      setProblem(SERVER_DOWN);
    } finally {
      setSubmitting(false);
    }
  }

  if (loadError) return <p className="manual-run__problem">{loadError}</p>;
  if (!options) return <p role="status">Loading the prompts…</p>;
  if (options.length === 0) {
    return (
      <p className="manual-run__problem">
        No released prompt versions. Release one with <code>npm run prompts:release</code>.
      </p>
    );
  }

  return (
    <form className="manual-run" onSubmit={onSubmit}>
      <h2>New manual run</h2>
      <p>
        Copy the prompt into any model, then paste its answer or upload the file it wrote. The run
        is stored on the <code>manual</code> host.
      </p>

      <fieldset>
        <legend>1. Prompt</legend>
        <label>
          Prompt version{' '}
          <select value={selected} onChange={(e) => setSelected(e.target.value)}>
            {options.map((o) => (
              <option key={o.key} value={o.key}>
                {o.label} ({o.title})
              </option>
            ))}
          </select>
        </label>
        <div className="manual-run__row" role="radiogroup" aria-label="Mode">
          {MODES.map((m) => (
            <label key={m}>
              <input
                type="radio"
                name="mode"
                value={m}
                checked={mode === m}
                onChange={() => setMode(m)}
              />{' '}
              {m}
            </label>
          ))}
        </div>
        <div className="manual-run__row">
          <label>
            <input
              type="checkbox"
              checked={webAllowed}
              disabled={mode === 'one-shot'}
              onChange={(e) => setWeb(e.target.checked)}
            />{' '}
            web search allowed
          </label>
          <label>
            <input
              type="checkbox"
              checked={subagentsAllowed}
              disabled={mode === 'one-shot'}
              onChange={(e) => setSubagents(e.target.checked)}
            />{' '}
            subagents allowed
          </label>
          {mode === 'one-shot' && <span className="manual-run__hint">one-shot uses no tools</span>}
        </div>
        <div className="manual-run__row">
          <label>
            <input
              type="checkbox"
              checked={solidBackingAllowed}
              disabled={option?.solidBackingOption !== true}
              onChange={(e) => setSolidBacking(e.target.checked)}
            />{' '}
            solid backing allowed
          </label>
          {option && !option.solidBackingOption && (
            <span className="manual-run__hint">
              not in this prompt: its preamble has no solid-backing rule
            </span>
          )}
        </div>
        {composed.kind === 'ready' ? (
          <>
            <textarea
              className="manual-run__prompt"
              readOnly
              value={composed.prompt.text}
              aria-label="Composed prompt"
              rows={12}
            />
            <div className="manual-run__row">
              <button type="button" onClick={() => void copyPrompt()}>
                Copy prompt
              </button>
              <span className="manual-run__hint" title={composed.prompt.sha256}>
                sha256 {shortHash(composed.prompt.sha256)}…
              </span>
              {copyState?.ok === true && <span role="status">Copied.</span>}
              {copyState?.ok === false && (
                <span role="status">Copy failed; select the text and copy it by hand.</span>
              )}
            </div>
          </>
        ) : (
          <p role="status" className={composed.kind === 'error' ? 'manual-run__problem' : ''}>
            {composed.kind === 'loading' ? 'Composing the prompt…' : composed.message}
          </p>
        )}
      </fieldset>

      <fieldset>
        <legend>2. Who answered</legend>
        <label>
          Model{' '}
          <input
            type="text"
            value={model}
            maxLength={200}
            placeholder="e.g. ChatGPT, GPT-5 Thinking"
            onChange={(e) => setModel(e.target.value)}
          />
        </label>
        <label>
          Family{' '}
          <select value={family} onChange={(e) => setFamily(e.target.value as Family | '')}>
            <option value="">choose…</option>
            {FAMILIES.map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </select>
        </label>
        <p className="manual-run__hint">
          Stored as you write it. The family is your pick; ArtSCII does not guess it from the name.
        </p>
      </fieldset>

      <fieldset>
        <legend>3. Answer</legend>
        <textarea
          className="manual-run__answer"
          value={answer}
          rows={10}
          aria-label="Answer"
          placeholder="Paste the whole reply with its ```html block, or the HTML document itself."
          onChange={(e) => {
            setAnswer(e.target.value);
            setCollectedVia('paste');
            setFileName(null);
          }}
        />
        <div className="manual-run__row">
          <label>
            Or upload a file{' '}
            <input
              type="file"
              accept=".html,.htm,.md,.txt,text/html,text/plain,text/markdown"
              onChange={(e) => void onFile(e)}
            />
          </label>
          {fileName && <span className="manual-run__hint">from {fileName}</span>}
        </div>
      </fieldset>

      {problem && (
        <p className="manual-run__problem" role="alert">
          {problem}
        </p>
      )}
      <div className="manual-run__row">
        <button type="submit" disabled={submitting || missing.length > 0}>
          {submitting ? 'Saving…' : 'Save and render'}
        </button>
        {missing.length > 0 && (
          <span className="manual-run__hint">Still needed: {missing.join(', ')}.</span>
        )}
        <a href={homeHref}>Cancel</a>
      </div>
    </form>
  );
}
