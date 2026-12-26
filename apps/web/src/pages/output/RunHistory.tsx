import {
  useCallback,
  useEffect,
  useState,
  type ChangeEvent,
  type FormEvent,
  type ReactNode,
} from 'react';
import {
  composeFollowUp,
  FOLLOWUP_TEXT_MAX,
  followUpApiPath,
  manualFollowUpApiPath,
  runHistoryApiPath,
  type FollowUpResponse,
  type HistoryTurn,
  type PendingFollowUp,
  type RunHistory as History,
} from '@artscii/shared/followups';
import { FAKE_HOST_PREFIX, type CollectedVia, type OutputDetail } from '@artscii/shared/runs';
import { errorText, getJson, postJson, SERVER_DOWN } from '../../api.ts';
import { Id } from '../../components/Id.tsx';
import { formatTime } from '../../format.ts';
import { MAX_COMPARED_OUTPUTS, outputsHref } from '../../routes.ts';
import './RunHistory.css';

/** While a follow-up is queued or running, the history looks again this often. */
const PENDING_POLL_MS = 4000;

type Loaded =
  { kind: 'loading' } | { kind: 'ready'; history: History } | { kind: 'error'; message: string };

function isHistory(body: unknown): body is History {
  return typeof body === 'object' && body !== null && Array.isArray((body as History).turns);
}

function isFollowUpResponse(body: unknown): body is FollowUpResponse {
  const status = (body as FollowUpResponse | null)?.status;
  return status === 'queued' || status === 'done' || status === 'failed';
}

/** Decodes an uploaded file as strict UTF-8 and keeps a byte order mark, as the manual run page does. */
async function readUtf8(file: File): Promise<string> {
  const bytes = await file.arrayBuffer();
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

const PENDING_WORDS: Record<PendingFollowUp['status'], string> = {
  queued: 'queued',
  claimed: 'running',
  failed: 'not sent',
};

function turnLabel(t: HistoryTurn): string {
  return t.kind === 'initial' ? 'first answer' : t.kind === 'followup' ? 'follow-up' : 'loop round';
}

/** One entry: a round with its output, a turn that produced none, or a follow-up still on its way. */
function Entry({
  title,
  what,
  text,
  error,
  current,
  actions,
}: {
  title: string;
  what: string;
  text: string | null;
  error: string | null;
  current: boolean;
  actions: ReactNode;
}) {
  return (
    <li className={`run-history__item${current ? ' run-history__item--current' : ''}`}>
      <div className="run-history__head">
        <span className="run-history__round">{title}</span>
        <span className="run-history__what">{what}</span>
        <span className="run-history__actions">{actions}</span>
      </div>
      {text !== null && <p className="run-history__text">{text}</p>}
      {error !== null && <p className="run-history__error">{error}</p>}
    </li>
  );
}

/**
 * The chain of outputs of one run with their rounds, and the follow-up box under it. Shown under a single
 * output; the box appears on the run's latest output only, since a follow-up continues the thread from there.
 */
export function RunHistory({ output }: { output: OutputDetail }) {
  const [state, setState] = useState<Loaded>({ kind: 'loading' });
  const [reload, setReload] = useState(0);
  const refresh = useCallback(() => setReload((n) => n + 1), []);

  useEffect(() => {
    const abort = new AbortController();
    getJson(runHistoryApiPath(output.runId), abort.signal)
      .then((res) => {
        if (res.ok && isHistory(res.body)) setState({ kind: 'ready', history: res.body });
        else
          setState({
            kind: 'error',
            message: errorText(res, 'The run history could not be loaded. Reload the page.'),
          });
      })
      .catch(() => {
        if (!abort.signal.aborted) setState({ kind: 'error', message: SERVER_DOWN });
      });
    return () => abort.abort();
  }, [output.runId, reload]);

  const pending =
    state.kind === 'ready' &&
    state.history.followUps.some((f) => f.status === 'queued' || f.status === 'claimed');
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(refresh, PENDING_POLL_MS);
    return () => clearTimeout(timer);
  }, [pending, reload, refresh]);

  if (state.kind !== 'ready') {
    return (
      <section className="run-history" aria-label="Rounds and follow-ups">
        <p role="status" className={state.kind === 'error' ? 'run-history__error' : ''}>
          {state.kind === 'loading' ? 'Loading the rounds…' : state.message}
        </p>
      </section>
    );
  }

  return <RunHistoryView output={output} history={state.history} onSent={refresh} />;
}

/** The rounds and the box for a loaded history; separate from the loading so tests can render it. */
export function RunHistoryView({
  output,
  history: h,
  onSent,
}: {
  output: OutputDetail;
  history: History;
  onSent: () => void;
}) {
  const outputs = h.turns.flatMap((t) => (t.output ? [t.output] : []));
  const latest = outputs.find((o) => o.id === h.latestOutputId) ?? null;
  const recent = outputs.slice(-MAX_COMPARED_OUTPUTS).map((o) => o.id);
  const pendingOnes = h.followUps.filter((f) => f.status !== 'failed');
  const failedOnes = h.followUps.filter((f) => f.status === 'failed');

  return (
    <section className="run-history" aria-label="Rounds and follow-ups">
      <div className="run-history__chain">
        <h3>Rounds of this run</h3>
        <ol className="run-history__list">
          {h.turns.map((t) => {
            const o = t.output;
            const isThis = o?.id === output.id;
            const status = t.status === 'done' ? '' : ` · ${t.status}`;
            // The run's first turn is the one "Start anyway" let past the limit gate.
            const over =
              t.kind === 'initial' && h.startedOverLimit
                ? ` · started over the limit (${h.startedOverLimit.state})`
                : '';
            return (
              <Entry
                key={`turn-${t.ordinal}`}
                title={o ? `Round ${o.round}` : `Turn ${t.ordinal}`}
                what={`${turnLabel(t)}${status}${over} · ${formatTime(t.completedAt ?? t.requestedAt)}`}
                text={t.text}
                error={t.error}
                current={isThis}
                actions={
                  o ? (
                    <>
                      {isThis ? (
                        <span className="run-history__this">this output</span>
                      ) : (
                        <a href={outputsHref([o.id])}>Open</a>
                      )}
                      {o.parentOutputId && (
                        <a href={outputsHref([o.parentOutputId, o.id])}>Compare with parent</a>
                      )}
                    </>
                  ) : null
                }
              />
            );
          })}
          {[...failedOnes, ...pendingOnes]
            .sort((a, b) => a.ordinal - b.ordinal)
            .map((f) => (
              <Entry
                key={`job-${f.jobId}`}
                title={`Turn ${f.ordinal}`}
                what={`follow-up · ${PENDING_WORDS[f.status]} · ${formatTime(f.updatedAt)}`}
                text={f.text}
                error={f.error}
                current={false}
                actions={null}
              />
            ))}
        </ol>
        {recent.length > 1 && (
          <p className="run-history__compare">
            <a href={outputsHref(recent)}>
              Compare {recent.length === outputs.length ? 'all' : `the last ${recent.length}`}{' '}
              rounds side by side
            </a>
          </p>
        )}
      </div>
      <FollowUpBox
        output={output}
        history={h}
        latestRound={latest?.round ?? null}
        onSent={onSent}
      />
    </section>
  );
}

function FollowUpBox({
  output,
  history,
  latestRound,
  onSent,
}: {
  output: OutputDetail;
  history: History;
  latestRound: number | null;
  onSent: () => void;
}) {
  const [text, setText] = useState('');
  const [answer, setAnswer] = useState('');
  const [collectedVia, setCollectedVia] = useState<CollectedVia>('paste');
  const [fileName, setFileName] = useState<string | null>(null);
  const [copied, setCopied] = useState<boolean | null>(null);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);

  const manual = history.hostKind === 'manual';
  const isLatest = history.latestOutputId === output.id;

  if (history.blocked) {
    return (
      <div className="run-history__followup">
        <h3>Follow-up</h3>
        <p className="run-history__hint" role="note">
          {history.blocked}
        </p>
      </div>
    );
  }
  if (!isLatest) {
    return (
      <div className="run-history__followup">
        <h3>Follow-up</h3>
        <p className="run-history__hint" role="note">
          Follow-ups continue from the run&apos;s latest output
          {latestRound === null ? '' : `, round ${latestRound}`}.{' '}
          {history.latestOutputId && (
            <a href={outputsHref([history.latestOutputId])}>Open the latest output</a>
          )}
        </p>
      </div>
    );
  }

  const message = text.trim() ? composeFollowUp(text, 'manual', output.round) : '';
  const missing = [!text.trim() && 'what should change', manual && !answer && 'the answer'].filter(
    Boolean,
  );

  async function copyMessage() {
    try {
      await navigator.clipboard.writeText(message);
      setCopied(true);
    } catch {
      setCopied(false);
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

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (missing.length > 0) return;
    setSending(true);
    setProblem(null);
    setSent(null);
    try {
      const res = manual
        ? await postJson(manualFollowUpApiPath(output.id), { text, answer, collectedVia })
        : await postJson(followUpApiPath(output.id), { text });
      if (res.ok && isFollowUpResponse(res.body)) {
        const body = res.body;
        if (body.status === 'done') {
          window.location.hash = outputsHref([body.outputId]);
          return;
        }
        if (body.status === 'failed') {
          setProblem(`Turn ${body.ordinal} was recorded as failed. ${body.message}`);
        } else {
          setText('');
          setSent(
            `Queued as turn ${body.ordinal}. The runner on ${output.target.hostId} sends it to the run's thread; ` +
              'the new round appears above when it is collected.',
          );
        }
        onSent();
      } else {
        setProblem(errorText(res, 'The follow-up could not be sent.'));
      }
    } catch {
      setProblem(SERVER_DOWN);
    } finally {
      setSending(false);
    }
  }

  return (
    <form className="run-history__followup" onSubmit={onSubmit}>
      <h3>Follow-up on round {output.round}</h3>
      <label className="run-history__field">
        What should change?
        <textarea
          value={text}
          rows={4}
          maxLength={FOLLOWUP_TEXT_MAX}
          placeholder="e.g. Make the petals open more slowly and add a stem that sways."
          onChange={(e) => {
            setText(e.target.value);
            setCopied(null);
          }}
        />
      </label>
      {manual ? (
        <>
          <p className="run-history__hint">
            Send this to the chat that wrote round {output.round}, then paste its answer. ArtSCII
            adds the line under the dashes.
          </p>
          <textarea
            className="run-history__message"
            readOnly
            value={message}
            rows={5}
            aria-label="Message to copy"
            placeholder="The message to copy appears here."
          />
          <div className="run-history__row">
            <button type="button" disabled={!message} onClick={() => void copyMessage()}>
              Copy message
            </button>
            {copied === true && <span role="status">Copied.</span>}
            {copied === false && (
              <span role="status">Copy failed; select the text and copy it by hand.</span>
            )}
          </div>
          <label className="run-history__field">
            Answer
            <textarea
              value={answer}
              rows={6}
              placeholder="Paste the whole reply with its ```html block, or the HTML document itself."
              onChange={(e) => {
                setAnswer(e.target.value);
                setCollectedVia('paste');
                setFileName(null);
              }}
            />
          </label>
          <div className="run-history__row">
            <label>
              Or upload a file{' '}
              <input
                type="file"
                accept=".html,.htm,.md,.txt,text/html,text/plain,text/markdown"
                onChange={(e) => void onFile(e)}
              />
            </label>
            {fileName && <span className="run-history__hint">from {fileName}</span>}
          </div>
        </>
      ) : output.target.hostId.startsWith(FAKE_HOST_PREFIX) ? (
        <p className="run-history__hint">
          Goes to the fake launcher on <Id>{output.target.hostId}</Id>, which answers with the same
          canned tulip. No T3 thread and no limit are used.
        </p>
      ) : (
        <p className="run-history__hint">
          Goes to the run&apos;s T3 thread on <Id>{output.target.hostId}</Id>. Round {output.round}
          &apos;s index.html is put back in the run folder first; the model sees it as a file, not
          in the message.
        </p>
      )}
      {problem && (
        <p className="run-history__error" role="alert">
          {problem}
        </p>
      )}
      {sent && (
        <p className="run-history__hint" role="status">
          {sent}
        </p>
      )}
      <div className="run-history__row">
        <button type="submit" disabled={sending || missing.length > 0}>
          {sending ? 'Sending…' : manual ? 'Save and render' : 'Send follow-up'}
        </button>
        {missing.length > 0 && (
          <span className="run-history__hint">Still needed: {missing.join(', ')}.</span>
        )}
      </div>
    </form>
  );
}
