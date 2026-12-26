import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  CLIP_KINDS,
  CLIP_SPECS,
  EXPORTS_PATH,
  MAX_EXPORT_DURATION_S,
  MIN_EXPORT_DURATION_S,
  TITLE_CARD_MS,
  clipDownloadPath,
  outputExportApiPath,
  outputExportJobsApiPath,
  type ClipInfo,
  type ClipKind,
  type ExportClipResponse,
  type ExportJobInfo,
  type ExportJobStatus,
  type ExportView,
} from '@artscii/shared/exports';
import { errorText, getJson, postJson, SERVER_DOWN } from '../../api.ts';
import { Id } from '../../components/Id.tsx';
import { formatBytes, formatTime } from '../../format.ts';
import { outputsHref } from '../../routes.ts';
import './ExportPage.css';

/** How often the page asks again while a recording is queued or running. */
const POLL_MS = 2000;

const KIND_NOTES: Record<ClipKind, string> = {
  gif: 'loops, for chats and READMEs',
  mp4: 'H.264, landscape',
  tiktok: 'H.264, from the 1080×1920 viewport',
};

/** A job's status in the run board's words and markers, so one mapping holds everywhere. */
const STATUS: Record<ExportJobStatus, { marker: string; text: string }> = {
  queued: { marker: 'queued', text: 'queued' },
  claimed: { marker: 'running', text: 'recording' },
  done: { marker: 'done', text: 'done' },
  failed: { marker: 'failed', text: 'failed' },
};

function isExportView(body: unknown): body is ExportView {
  return (
    typeof body === 'object' &&
    body !== null &&
    Array.isArray((body as ExportView).jobs) &&
    Array.isArray((body as ExportView).clips)
  );
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1)} s`;
}

function kindList(kinds: readonly ClipKind[]): string {
  return kinds.map((k) => CLIP_SPECS[k].label).join(', ');
}

export interface ExportDraft {
  kinds: ClipKind[];
  durationS: string;
  titleCard: boolean;
}

/** The problem with the draft, or null when it can be sent. */
export function draftProblem(draft: ExportDraft): string | null {
  if (draft.kinds.length === 0) return 'Pick at least one format.';
  const n = Number(draft.durationS);
  if (!Number.isInteger(n) || n < MIN_EXPORT_DURATION_S || n > MAX_EXPORT_DURATION_S) {
    return `Length: a whole number of seconds from ${MIN_EXPORT_DURATION_S} to ${MAX_EXPORT_DURATION_S}.`;
  }
  return null;
}

export function ExportForm({
  view,
  draft,
  busy,
  problem,
  onChange,
  onSubmit,
}: {
  view: ExportView;
  draft: ExportDraft;
  busy: boolean;
  problem: string | null;
  onChange: (draft: ExportDraft) => void;
  onSubmit: () => void;
}) {
  const open = view.jobs.some((j) => j.status === 'queued' || j.status === 'claimed');
  const invalid = draftProblem(draft);
  const toggle = (kind: ClipKind) =>
    onChange({
      ...draft,
      kinds: draft.kinds.includes(kind)
        ? draft.kinds.filter((k) => k !== kind)
        : CLIP_KINDS.filter((k) => k === kind || draft.kinds.includes(k)),
    });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!invalid && !open && !busy) onSubmit();
  };
  const loop =
    view.output.durationS === null
      ? `The prompt sets no loop length; ${view.defaultDurationS} s by default.`
      : `The prompt's loop is ${view.output.durationS} s.`;
  return (
    <form className="export__form" onSubmit={submit} noValidate>
      <fieldset>
        <legend>New recording</legend>
        <div className="export__kinds" role="group" aria-label="Formats">
          {CLIP_KINDS.map((kind) => {
            const spec = CLIP_SPECS[kind];
            return (
              <label key={kind} className="export__check">
                <input
                  type="checkbox"
                  checked={draft.kinds.includes(kind)}
                  onChange={() => toggle(kind)}
                />
                <span>
                  <strong>{spec.label}</strong>{' '}
                  <span className="export__hint">
                    {spec.width}×{spec.height}, {spec.fps} fps, {KIND_NOTES[kind]}
                  </span>
                </span>
              </label>
            );
          })}
        </div>
        <label className="export__field" htmlFor="export-duration">
          Length in seconds
          <input
            id="export-duration"
            type="number"
            inputMode="numeric"
            min={MIN_EXPORT_DURATION_S}
            max={MAX_EXPORT_DURATION_S}
            step={1}
            value={draft.durationS}
            onChange={(e) => onChange({ ...draft, durationS: e.target.value })}
          />
        </label>
        <p className="export__hint">{loop} Recording runs in real time on the capture worker.</p>
        <label className="export__check">
          <input
            type="checkbox"
            checked={draft.titleCard}
            onChange={(e) => onChange({ ...draft, titleCard: e.target.checked })}
          />
          <span>
            Title card{' '}
            <span className="export__hint">
              “{view.titleCard.title}” and “{view.titleCard.subtitle}” for {TITLE_CARD_MS / 1000} s
              before the piece
            </span>
          </span>
        </label>
        <div className="export__row">
          <button type="submit" disabled={invalid !== null || open || busy}>
            {busy ? 'Queueing…' : 'Record'}
          </button>
          {(problem ?? invalid) && (
            <span className="export__problem" role="alert">
              {problem ?? invalid}
            </span>
          )}
          {!problem && !invalid && open && (
            <span className="export__hint" role="status">
              A recording of this output is queued or running.
            </span>
          )}
        </div>
      </fieldset>
    </form>
  );
}

export function ExportJobs({ jobs }: { jobs: ExportJobInfo[] }) {
  return (
    <section className="export__jobs">
      <h3>Recordings</h3>
      {jobs.length === 0 ? (
        <p className="export__empty">No recordings yet.</p>
      ) : (
        <table className="export__table">
          <thead>
            <tr>
              <th scope="col">Asked</th>
              <th scope="col">Formats</th>
              <th scope="col">Length</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {jobs.map((job) => (
              <tr key={job.jobId}>
                <td className="export__num">{formatTime(job.createdAt)}</td>
                <td>
                  {kindList(job.kinds)}
                  {job.titleCard ? ', title card' : ''}
                </td>
                <td className="export__num">{seconds(job.durationMs)}</td>
                <td>
                  <span className="board__status" data-status={STATUS[job.status].marker}>
                    {STATUS[job.status].text}
                  </span>
                  {job.error && <p className="export__problem">{job.error}</p>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function Preview({ clip }: { clip: ClipInfo }) {
  const [unplayable, setUnplayable] = useState(false);
  const src = clipDownloadPath(clip.captureId);
  const label = `${CLIP_SPECS[clip.kind].label} preview`;
  // Clips are ffmpeg's own output from screenshots, not model code, so they may play on the app's origin.
  if (clip.kind === 'gif') {
    return <img className="export__preview" src={src} alt={label} loading="lazy" />;
  }
  // Chromium builds without H.264 (Playwright's, some Linux distributions) cannot play the MP4s; an empty black
  // box would look like a broken clip.
  if (unplayable) {
    return (
      <p className="export__preview export__no-preview export__hint">
        No preview: this browser cannot play H.264. Download the clip to watch it.
      </p>
    );
  }
  return (
    <video
      className="export__preview"
      src={src}
      aria-label={label}
      muted
      loop
      playsInline
      controls
      preload="metadata"
      onError={() => setUnplayable(true)}
    />
  );
}

export function ExportClips({
  clips,
  exporting,
  problems,
  onExport,
}: {
  clips: ClipInfo[];
  exporting: string | null;
  problems: Record<string, string>;
  onExport: (captureId: string) => void;
}) {
  return (
    <section className="export__clips">
      <h3>Clips</h3>
      {clips.length === 0 ? (
        <p className="export__empty">No clips yet. Record one above.</p>
      ) : (
        <div className="export__scroll">
          <table className="export__table">
            <thead>
              <tr>
                <th scope="col">Preview</th>
                <th scope="col">Format</th>
                <th scope="col">Frame</th>
                <th scope="col">Length</th>
                <th scope="col">File size</th>
                <th scope="col">Made</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {clips.map((clip) => (
                <tr key={clip.captureId}>
                  <td>
                    <Preview clip={clip} />
                  </td>
                  <td>
                    {CLIP_SPECS[clip.kind].label}
                    {clip.titleCard && <span className="export__hint"> with title card</span>}
                  </td>
                  <td className="export__num">
                    {clip.width}×{clip.height}
                  </td>
                  <td className="export__num">{seconds(clip.durationMs)}</td>
                  <td className="export__num">{formatBytes(clip.bytes)}</td>
                  <td className="export__num">{formatTime(clip.createdAt)}</td>
                  <td>
                    <div className="export__actions">
                      <a href={clipDownloadPath(clip.captureId)} download={clip.exportName}>
                        Download
                      </a>
                      {clip.exported ? (
                        <span className="export__saved">
                          In exports as <Id>{clip.exportName}</Id>
                        </span>
                      ) : (
                        <button
                          type="button"
                          disabled={exporting !== null}
                          onClick={() => onExport(clip.captureId)}
                        >
                          {exporting === clip.captureId ? 'Adding…' : 'Add to exports'}
                        </button>
                      )}
                    </div>
                    {problems[clip.captureId] && (
                      <p className="export__problem" role="alert">
                        {problems[clip.captureId]}
                      </p>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

type Loaded =
  { kind: 'loading' } | { kind: 'ready'; view: ExportView } | { kind: 'error'; message: string };

async function fetchView(outputId: string, signal?: AbortSignal): Promise<Loaded> {
  try {
    const res = await getJson(outputExportApiPath(outputId), signal);
    if (res.ok && isExportView(res.body)) return { kind: 'ready', view: res.body };
    return {
      kind: 'error',
      message: errorText(res, 'This output could not be loaded. Open it from the run list.'),
    };
  } catch {
    return { kind: 'error', message: SERVER_DOWN };
  }
}

/** GIF, MP4 and 9:16 export of one output: ask for a recording, follow it, download or keep the clips. */
export function ExportPage({ outputId }: { outputId: string }) {
  const [state, setState] = useState<Loaded>({ kind: 'loading' });
  const [draft, setDraft] = useState<ExportDraft | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [exporting, setExporting] = useState<string | null>(null);
  const [clipProblems, setClipProblems] = useState<Record<string, string>>({});

  // Sets state only from a promise callback, never synchronously inside an effect.
  const apply = useCallback((loaded: Loaded) => {
    setState(loaded);
    if (loaded.kind !== 'ready') return;
    setDraft(
      (d) =>
        d ?? {
          kinds: ['mp4', 'tiktok'],
          durationS: String(loaded.view.defaultDurationS),
          titleCard: false,
        },
    );
  }, []);

  const load = useCallback(
    (signal?: AbortSignal): Promise<void> =>
      fetchView(outputId, signal).then((loaded) => {
        if (!signal?.aborted) apply(loaded);
      }),
    [outputId, apply],
  );

  useEffect(() => {
    const abort = new AbortController();
    void load(abort.signal);
    return () => abort.abort();
  }, [load]);

  const active =
    state.kind === 'ready' &&
    state.view.jobs.some((j) => j.status === 'queued' || j.status === 'claimed');
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [active, load]);

  async function record() {
    if (!draft) return;
    setBusy(true);
    setProblem(null);
    try {
      const res = await postJson(outputExportJobsApiPath(outputId), {
        kinds: draft.kinds,
        durationS: Number(draft.durationS),
        titleCard: draft.titleCard,
      });
      if (!res.ok) setProblem(errorText(res, 'The recording could not be queued.'));
      await load();
    } catch {
      setProblem(SERVER_DOWN);
    } finally {
      setBusy(false);
    }
  }

  async function addToExports(captureId: string) {
    setExporting(captureId);
    setClipProblems((p) => {
      const next = { ...p };
      delete next[captureId];
      return next;
    });
    try {
      const res = await postJson(EXPORTS_PATH, { captureId });
      if (res.ok) {
        const { name } = res.body as ExportClipResponse;
        setState((s) =>
          s.kind === 'ready'
            ? {
                kind: 'ready',
                view: {
                  ...s.view,
                  clips: s.view.clips.map((c) =>
                    c.captureId === captureId ? { ...c, exported: true, exportName: name } : c,
                  ),
                },
              }
            : s,
        );
      } else {
        const message = errorText(res, 'The clip could not be added to exports.');
        setClipProblems((p) => ({ ...p, [captureId]: message }));
      }
    } catch {
      setClipProblems((p) => ({ ...p, [captureId]: SERVER_DOWN }));
    } finally {
      setExporting(null);
    }
  }

  return (
    <div className="export">
      {state.kind !== 'ready' || !draft ? (
        <>
          <p>
            <a href={outputsHref([outputId])}>← Back to the output</a>
          </p>
          <p role="status" className={state.kind === 'error' ? 'export__problem' : ''}>
            {state.kind === 'error' ? state.message : 'Loading the export…'}
          </p>
        </>
      ) : (
        <>
          {/* The title first: the designed themes mark a page's first heading. */}
          <h2>
            Export <Id>{state.view.output.promptLabel}</Id> by <Id>{state.view.output.model}</Id>
          </h2>
          <p>
            <a href={outputsHref([outputId])}>← Back to the output</a>
          </p>
          <p className="export__intro">
            GIF and MP4 clips of this output, recorded in real time and encoded with ffmpeg.
            Downloads go to your browser; “Add to exports” copies a clip into{' '}
            <code>DATA_DIR/exports/</code> for posting. Nothing is posted by ArtSCII.
          </p>
          <div className="export__layout">
            <ExportForm
              view={state.view}
              draft={draft}
              busy={busy}
              problem={problem}
              onChange={(d) => {
                setDraft(d);
                setProblem(null);
              }}
              onSubmit={() => void record()}
            />
            <ExportJobs jobs={state.view.jobs} />
          </div>
          <ExportClips
            clips={state.view.clips}
            exporting={exporting}
            problems={clipProblems}
            onExport={(id) => void addToExports(id)}
          />
        </>
      )}
    </div>
  );
}
