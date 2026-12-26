import { useEffect, useState, type FormEvent } from 'react';
import { PROMPTS_PATH, type PromptVersionDetail, type Tier } from '@artscii/shared/prompts';
import {
  ANCHOR_POINTS,
  COMMENT_MAX_LENGTH,
  NOT_APPLICABLE,
  RUBRICS_PATH,
  SCORE_MAX,
  SCORE_MIN,
  SCORING_QUEUE_PATH,
  appliesTo,
  defaultCriteria,
  overallScore,
  scoringRenderUrlPath,
  scoringScorePath,
  type BlindScore,
  type CriteriaValues,
  type CriterionValue,
  type RubricView,
  type ScoringItem,
  type ScoringQueue,
  type ScoringScoreRequest,
} from '@artscii/shared/scores';
import { errorText, getJson, putJson, SERVER_DOWN } from '../../api.ts';
import { Id } from '../../components/Id.tsx';
import { OutputFrame } from '../../components/OutputFrame.tsx';
import { newRunHref, scoringSeedHref } from '../../routes.ts';
import './ScoringPage.css';

const POINTS = Array.from({ length: SCORE_MAX - SCORE_MIN + 1 }, (_, i) => SCORE_MIN + i);

/** A fresh session seed: random, short and safe in a URL. Not a secret, only an order. */
export function newSeed(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('');
}

export function formatOverall(overall: number): string {
  return overall.toFixed(1).replace(/\.0$/, '');
}

function isRubricList(body: unknown): body is RubricView[] {
  return Array.isArray(body) && body.every((r) => typeof (r as RubricView).version === 'number');
}

function isQueue(body: unknown): body is ScoringQueue {
  return typeof body === 'object' && body !== null && Array.isArray((body as ScoringQueue).items);
}

function isScore(body: unknown): body is BlindScore {
  return (
    typeof body === 'object' && body !== null && typeof (body as BlindScore).overall === 'number'
  );
}

type Loaded =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; rubric: RubricView; items: ScoringItem[] };

/**
 * Blind scoring: one output at a time, in a seeded random order, with rubric v<N> next to it. The page
 * knows each output only by its handle in this session; no output id reaches the browser (ADR 0008).
 */
export function ScoringPage({ seed }: { seed: string | null }) {
  // A visit without a seed gets one, written into the hash so a reload keeps the order.
  useEffect(() => {
    if (seed === null) window.location.replace(scoringSeedHref(newSeed()));
  }, [seed]);

  if (seed === null) return <p role="status">Shuffling the outputs…</p>;
  // A new key per seed: "New order" starts a fresh session.
  return <ScoringSession key={seed} seed={seed} />;
}

function ScoringSession({ seed }: { seed: string }) {
  const [state, setState] = useState<Loaded>({ kind: 'loading' });
  const [index, setIndex] = useState(0);
  // Bumped on every save, so the form starts again from what the server stored.
  const [saves, setSaves] = useState(0);

  useEffect(() => {
    const abort = new AbortController();
    (async () => {
      const rubrics = await getJson(RUBRICS_PATH, abort.signal);
      if (!rubrics.ok || !isRubricList(rubrics.body) || rubrics.body.length === 0) {
        setState({
          kind: 'error',
          message: rubrics.ok
            ? 'No released rubric. Release one with npm run rubrics:release and restart the server.'
            : errorText(rubrics, 'The rubric could not be loaded. Reload the page.'),
        });
        return;
      }
      // The newest released rubric; older scores stay with their own version.
      const rubric = rubrics.body[rubrics.body.length - 1]!;
      const query = new URLSearchParams({ rubric: String(rubric.version), seed });
      const queue = await getJson(`${SCORING_QUEUE_PATH}?${query}`, abort.signal);
      if (!queue.ok || !isQueue(queue.body)) {
        setState({
          kind: 'error',
          message: errorText(queue, 'The outputs to score could not be loaded. Reload the page.'),
        });
        return;
      }
      const items = queue.body.items;
      const firstOpen = items.findIndex((i) => i.score === null);
      setIndex(firstOpen === -1 ? 0 : firstOpen);
      setState({ kind: 'ready', rubric, items });
    })().catch(() => {
      if (!abort.signal.aborted) setState({ kind: 'error', message: SERVER_DOWN });
    });
    return () => abort.abort();
  }, [seed]);

  if (state.kind === 'loading') return <p role="status">Loading the outputs to score…</p>;
  if (state.kind === 'error') return <p className="scoring__problem">{state.message}</p>;

  const { rubric, items } = state;
  if (items.length === 0) {
    return (
      <section className="scoring">
        <h2>Blind scoring</h2>
        <p>
          Nothing to score yet: there is no finished run.{' '}
          <a href={newRunHref}>Start a manual run</a> first.
        </p>
      </section>
    );
  }

  const item = items[Math.min(index, items.length - 1)]!;
  const scored = items.filter((i) => i.score !== null).length;
  const position = items.indexOf(item);

  const saved = (score: BlindScore, next: boolean) => {
    const updated = items.map((i) => (i.handle === item.handle ? { ...i, score } : i));
    setState({ kind: 'ready', rubric, items: updated });
    setSaves((n) => n + 1);
    if (next) {
      // The next output after this one that is still open, else simply the next one.
      const after = [...updated.slice(position + 1), ...updated.slice(0, position)];
      const open = after.find((i) => i.score === null);
      const target = open ?? updated[position + 1];
      if (target) setIndex(updated.indexOf(target));
    }
  };

  return (
    <section className="scoring">
      <header className="scoring__bar">
        <h2>Blind scoring</h2>
        <span>
          Output {position + 1} of {items.length} · {scored} scored · rubric {rubric.label}
        </span>
        <span className="scoring__nav">
          <button type="button" disabled={position === 0} onClick={() => setIndex(position - 1)}>
            ← Previous
          </button>
          <button
            type="button"
            disabled={position === items.length - 1}
            onClick={() => setIndex(position + 1)}
          >
            Next →
          </button>
          <a href={scoringSeedHref(newSeed())}>New order</a>
        </span>
      </header>
      {scored === items.length && (
        <p className="scoring__done" role="status">
          All {items.length} outputs are scored with rubric {rubric.label}. Changing a score edits
          it.
        </p>
      )}
      <div className="scoring__layout">
        <div>
          <OutputFrame
            renderUrlPath={scoringRenderUrlPath(item.handle, seed)}
            title={`Output ${position + 1}`}
          />
          <PromptBrief item={item} />
        </div>
        <ScoreForm
          key={`${item.handle}:${saves}`}
          rubric={rubric}
          seed={seed}
          item={item}
          hasNext={scored < items.length || position < items.length - 1}
          onSaved={saved}
        />
      </div>
    </section>
  );
}

/** The prompt version and its brief, which Fidelity is scored against. Nothing about who answered it. */
function PromptBrief({ item }: { item: ScoringItem }) {
  const [body, setBody] = useState<string | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    getJson(`${PROMPTS_PATH}/${item.slug}/versions/${item.version}`, abort.signal)
      .then((res) => {
        if (res.ok) setBody((res.body as PromptVersionDetail).body);
      })
      .catch(() => undefined);
    return () => abort.abort();
  }, [item.slug, item.version]);

  return (
    <dl className="scoring__meta">
      <dt>Prompt</dt>
      <dd>
        <Id>{item.promptLabel}</Id> ({item.promptTitle}), {item.tier}
      </dd>
      <dt>Brief</dt>
      <dd>
        {body === null ? (
          '…'
        ) : (
          <details>
            <summary>Show the brief</summary>
            <p className="scoring__brief">{body}</p>
          </details>
        )}
      </dd>
    </dl>
  );
}

interface ScoreFormProps {
  rubric: RubricView;
  seed: string;
  item: ScoringItem;
  hasNext: boolean;
  onSaved: (score: BlindScore, next: boolean) => void;
}

function ScoreForm({ rubric, seed, item, hasNext, onSaved }: ScoreFormProps) {
  const tier: Tier = item.tier;
  const [values, setValues] = useState<Record<string, CriterionValue | null>>(
    () => item.score?.criteria ?? defaultCriteria(rubric, tier),
  );
  const [comment, setComment] = useState(item.score?.comment ?? '');
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const missing = rubric.criteria.filter((c) => appliesTo(c, tier) && values[c.id] === null);
  const overall = missing.length === 0 ? overallScore(rubric, tier, values) : null;

  const save = async (next: boolean) => {
    if (missing.length > 0) return;
    setSaving(true);
    setProblem(null);
    const request: ScoringScoreRequest = {
      seed,
      rubricVersion: rubric.version,
      criteria: values as CriteriaValues,
      comment: comment.trim() === '' ? null : comment,
    };
    try {
      const res = await putJson(scoringScorePath(item.handle), request);
      if (res.ok && isScore(res.body)) onSaved(res.body, next);
      else setProblem(errorText(res, 'The score was not saved. Try again.'));
    } catch {
      setProblem(SERVER_DOWN);
    } finally {
      setSaving(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void save(hasNext);
  };

  return (
    <form
      className="scoring__form"
      onSubmit={submit}
      aria-label={`Score with rubric ${rubric.label}`}
    >
      {rubric.criteria.map((c) => {
        const applies = appliesTo(c, tier);
        return (
          <fieldset key={c.id} disabled={!applies} className={applies ? '' : 'scoring__na'}>
            <legend>
              {c.name}
              {c.weight !== 1 && <span className="scoring__weight"> ×{c.weight}</span>}
            </legend>
            {applies ? (
              <div className="scoring__points" role="radiogroup" aria-label={c.name}>
                {POINTS.map((p) => (
                  <label key={p}>
                    <input
                      type="radio"
                      name={c.id}
                      value={p}
                      checked={values[c.id] === p}
                      onChange={() => setValues((v) => ({ ...v, [c.id]: p }))}
                    />
                    {p}
                  </label>
                ))}
              </div>
            ) : (
              <p className="scoring__hint">
                {NOT_APPLICABLE}: does not apply to {tier} pieces.
              </p>
            )}
            {applies && (
              <ul className="scoring__anchors">
                {ANCHOR_POINTS.map((p) => (
                  <li key={p}>
                    <b>{p}</b> {c.anchors[p]}
                  </li>
                ))}
              </ul>
            )}
          </fieldset>
        );
      })}
      <label className="scoring__comment">
        Comment (optional)
        <textarea
          rows={3}
          maxLength={COMMENT_MAX_LENGTH}
          value={comment}
          onChange={(e) => setComment(e.target.value)}
        />
      </label>
      <p className="scoring__overall" aria-live="polite">
        {overall === null
          ? `Still to pick: ${missing.map((c) => c.name).join(', ')}.`
          : `Overall ${formatOverall(overall)} / 100`}
        {item.score && overall !== null && (
          <span className="scoring__saved">{` (saved: ${formatOverall(item.score.overall)})`}</span>
        )}
      </p>
      {problem && <p className="scoring__problem">{problem}</p>}
      <div className="scoring__actions">
        <button type="submit" disabled={saving || missing.length > 0}>
          {hasNext ? 'Save and next' : 'Save'}
        </button>
        {hasNext && (
          <button
            type="button"
            disabled={saving || missing.length > 0}
            onClick={() => void save(false)}
          >
            Save
          </button>
        )}
      </div>
    </form>
  );
}
