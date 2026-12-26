import { Fragment, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  BATCHES_PATH,
  BATCH_PREVIEW_PATH,
  LAUNCH_OPTIONS_PATH,
  effortOptions,
  type AccountEstimate,
  type LaunchCreated,
  type LaunchField,
  type LaunchHost,
  type LaunchInstance,
  type LaunchOptions,
  type LaunchPreview,
  type LaunchSettings,
  type PanelResolution,
} from '@artscii/shared/batches';
import { PROMPTS_PATH, type PromptSummary } from '@artscii/shared/prompts';
import {
  PRESETS_PATH,
  SETTINGS_PATH,
  settingDefinition,
  type Preset,
  type SettingsLayer,
  type SettingsView,
} from '@artscii/shared/settings';
import { errorText, getJson, postJson, SERVER_DOWN } from '../../api.ts';
import { Id } from '../../components/Id.tsx';
import { LimitSummary, waitText } from '../../components/limits/LimitState.tsx';
import { useDesignedTheme } from '../../themes/layout.ts';
import { boardBatchHref, settingsHref } from '../../routes.ts';
import {
  EMPTY_DRAFT,
  baseSettings,
  draftValues,
  sourceText,
  targetKey,
  toRequest,
  toggle,
  toggleTarget,
  withSetting,
  withTargetEffort,
  withoutSetting,
  type LaunchDraft,
  type LaunchKey,
} from './form.ts';
import './LaunchPage.css';

export interface LaunchData {
  options: LaunchOptions;
  prompts: PromptSummary[];
  presets: Preset[];
  global: SettingsLayer;
}

export interface LaunchFormProps {
  data: LaunchData;
  draft: LaunchDraft;
  preview: LaunchPreview | null;
  /** True while a preview for the current draft is on its way. */
  checking: boolean;
  launching: boolean;
  launchError: string | null;
  onChange: (next: LaunchDraft) => void;
  onLaunch: () => void;
}

function Problems({ messages }: { messages: readonly string[] }) {
  if (messages.length === 0) return null;
  return (
    <ul className="launch__problems" role="alert">
      {messages.map((m) => (
        <li key={m}>{m}</li>
      ))}
    </ul>
  );
}

/** Warnings shown at their field instead of in the list under the estimate. */
const PLACED_WARNINGS: readonly LaunchField[] = ['host.runs', 'targets'];

/** The batch effort in words: a level, or the provider's default. */
function batchEffortText(effort: string | null): string {
  return effort ?? 'provider default';
}

// A target's effort select: its own value is `v:<effort>`, so no effort can collide with the two fixed choices.
const EFFORT_BATCH = 'batch';
const EFFORT_DEFAULT = 'default';

/** The choices an instance offers: `high`, or `thought_level=low` when it has several effort options. */
function effortChoices(instance: LaunchInstance): { value: string; label: string }[] {
  const options = effortOptions(instance.options);
  return options.flatMap((o) =>
    o.values.map((v) =>
      options.length === 1
        ? { value: v, label: v }
        : { value: `${o.id}=${v}`, label: `${o.id} ${v}` },
    ),
  );
}

/** "Provider default (high)": the instance's default, when its cache reports one. */
function providerDefaultText(instance: LaunchInstance): string {
  const known = effortOptions(instance.options).flatMap((o) =>
    o.default === null ? [] : [o.default],
  );
  return known.length > 0 ? `Provider default (${known.join(', ')})` : 'Provider default';
}

/** Every effort the run host's instances offer, for the batch effort's choices. */
function hostEfforts(host: LaunchHost | null): string[] {
  const values = new Set<string>();
  for (const instance of host?.instances ?? []) {
    for (const o of effortOptions(instance.options)) for (const v of o.values) values.add(v);
  }
  return [...values];
}

function hostText(host: LaunchHost): string {
  return host.online ? host.id : `${host.id} (offline)`;
}

/** The panel member; in a designed theme its model is an id, in plain one string as before themes. */
function MemberText({ r }: { r: PanelResolution }) {
  const m = r.member;
  if (!useDesignedTheme())
    return `${m.model} (${m.family}) ${m.level}, accounts ${m.accounts.join(' or ')}`;
  return (
    <>
      <Id>{m.model}</Id> ({m.family}) {m.level}, accounts {m.accounts.join(' or ')}
    </>
  );
}

/**
 * The server's message about a panel member, with the member's model id in it kept whole in a designed theme
 * ("Panel member claude-" / "opus-5-5" otherwise). Plain gets the message as one text, as before themes.
 */
function ProblemText({ text, model }: { text: string; model: string }) {
  const designed = useDesignedTheme();
  if (!designed || !model || !text.includes(model)) return text;
  return text
    .split(model)
    .flatMap((part, i) => (i === 0 ? [part] : [<Id key={i}>{model}</Id>, part]));
}

/** The estimate's short answer to "will these turns wait?": a count, or how they start. */
export function waitsText(a: AccountEstimate): string {
  if (a.waitingTurns > 0) return `${a.waitingTurns} of ${a.workerTurns}`;
  if (a.workerTurns === 0) return '—';
  if (!a.limit) return 'unknown';
  const max = a.limit.maxParallel;
  return a.workerTurns > max ? `none, ${max} at a time` : 'none';
}

function optionsText(options: Record<string, string>): string {
  const entries = Object.entries(options);
  return entries.length === 0 ? 'default options' : entries.map(([k, v]) => `${k}=${v}`).join(', ');
}

/** The whole dialog for one draft. Pure, so a test can render every state without a server. */
export function LaunchForm(props: LaunchFormProps) {
  const { data, draft, preview, checking, launching, launchError, onChange, onLaunch } = props;
  const preset = data.presets.find((p) => p.id === draft.presetId) ?? null;
  const base = baseSettings(data.global, preset);
  const values = draftValues(base, draft);
  const runHost = data.options.hosts.find((h) => h.id === values['host.runs']) ?? null;
  const oneShot = values['run.mode'] === 'one-shot';
  // Picked prompts whose preamble has no solid-backing rule: the option does not change their text.
  const withoutSolidBacking = data.prompts
    .flatMap((p) => p.versions)
    .filter((v) => draft.prompts.includes(v.label) && !v.solidBackingOption)
    .map((v) => v.label);

  const problemsFor = (field: LaunchField) =>
    (preview?.problems ?? []).filter((p) => p.field === field).map((p) => p.message);
  const warningsFor = (field: LaunchField) =>
    (preview?.warnings ?? []).filter((w) => w.field === field).map((w) => w.message);
  const set = <K extends LaunchKey>(key: K, value: LaunchSettings[K]) =>
    onChange(withSetting(draft, base, key, value));

  // Render functions, not components: a component defined in here would remount its select on every change.
  function source(settingKey: LaunchKey) {
    const overridden = draft.override[settingKey] !== undefined;
    return (
      <span className="launch__source">
        {sourceText(settingKey, draft, data.global, preset)}
        {overridden ? (
          <button type="button" onClick={() => onChange(withoutSetting(draft, base, settingKey))}>
            Reset
          </button>
        ) : null}
      </span>
    );
  }

  function hostSelect(settingKey: 'host.runs' | 'host.judges') {
    const value = values[settingKey];
    const id = `launch-${settingKey}`;
    return (
      <div
        className="launch__setting"
        data-overridden={draft.override[settingKey] !== undefined || undefined}
      >
        <label htmlFor={id}>{settingDefinition(settingKey).label}</label>
        <select
          id={id}
          value={value ?? ''}
          onChange={(e) => set(settingKey, e.target.value === '' ? null : e.target.value)}
        >
          <option value="">Choose a host…</option>
          {data.options.hosts.map((h) => (
            <option key={h.id} value={h.id}>
              {hostText(h)}
            </option>
          ))}
          {value !== null && !data.options.hosts.some((h) => h.id === value) ? (
            <option value={value}>{value} (no runner)</option>
          ) : null}
        </select>
        {source(settingKey)}
        <Problems messages={problemsFor(settingKey)} />
      </div>
    );
  }

  // A picked target's effort: the batch's, the provider's default, or one the instance offers.
  function effortSelect(instance: LaunchInstance, model: string, key: string) {
    const own = draft.efforts[key];
    const value = !Object.hasOwn(draft.efforts, key)
      ? EFFORT_BATCH
      : own === null || own === undefined
        ? EFFORT_DEFAULT
        : `v:${own}`;
    const choices = effortChoices(instance);
    const listed = own != null && !choices.some((c) => c.value === own);
    return (
      <select
        className="launch__effort"
        aria-label={`Reasoning effort for ${model} on ${instance.accountLabel}`}
        value={value}
        onChange={(e) => {
          const v = e.target.value;
          onChange(
            withTargetEffort(
              draft,
              key,
              v === EFFORT_BATCH ? undefined : v === EFFORT_DEFAULT ? null : v.slice(2),
            ),
          );
        }}
      >
        <option value={EFFORT_BATCH}>Batch effort ({batchEffortText(values['run.effort'])})</option>
        <option value={EFFORT_DEFAULT}>{providerDefaultText(instance)}</option>
        {choices.map((c) => (
          <option key={c.value} value={`v:${c.value}`}>
            {c.label}
          </option>
        ))}
        {listed ? <option value={`v:${own}`}>{own} (not offered)</option> : null}
      </select>
    );
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    onLaunch();
  }

  const est = preview?.estimate;
  const general = (preview?.problems ?? []).filter((p) => p.field === null).map((p) => p.message);
  const otherFields = (preview?.problems ?? [])
    .filter(
      (p) =>
        p.field !== null &&
        !['prompts', 'targets', 'panel', 'host.runs', 'host.judges', 'run.effort'].includes(
          p.field,
        ),
    )
    .map((p) => p.message);
  const ready = preview?.ok === true && !checking;

  return (
    <form className="launch__form" onSubmit={submit} noValidate>
      {data.options.fake ? (
        <p className="launch__fake" role="note">
          The fake launcher is on: hosts named <code>fake-…</code> answer with a canned tulip after
          a few seconds. Nothing reaches T3 and no limit is spent.
        </p>
      ) : null}
      {data.options.hosts.length === 0 ? (
        <p className="launch__problem" role="alert">
          No T3 host has a runner yet, so nothing can be launched. Set{' '}
          <code>ARTSCII_FAKE_LAUNCHER=1</code> in <code>.env</code> to try the dialog with the fake
          launcher.
        </p>
      ) : null}

      <fieldset>
        <legend>Preset</legend>
        <div className="launch__setting">
          <label htmlFor="launch-preset">Start from</label>
          <select
            id="launch-preset"
            value={draft.presetId ?? ''}
            onChange={(e) =>
              onChange({ ...draft, presetId: e.target.value === '' ? null : e.target.value })
            }
          >
            <option value="">Global settings only</option>
            {data.presets.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <span className="launch__source">
            The preset fills the fields below; change any of them for this batch only.{' '}
            <a href={settingsHref}>Edit presets</a>
          </span>
        </div>
      </fieldset>

      <fieldset>
        <legend>Prompts</legend>
        <div className="launch__choices">
          {data.prompts.flatMap((p) =>
            p.versions.map((v) => (
              <label key={v.label}>
                <input
                  type="checkbox"
                  checked={draft.prompts.includes(v.label)}
                  onChange={() => onChange({ ...draft, prompts: toggle(draft.prompts, v.label) })}
                />{' '}
                <Id>{v.label}</Id> <span className="launch__hint">{v.title}</span>
              </label>
            )),
          )}
        </div>
        <Problems messages={problemsFor('prompts')} />
      </fieldset>

      <fieldset>
        <legend>Runs</legend>
        {hostSelect('host.runs')}
        {/* The server's warning, next to the field it is about and nowhere else. */}
        {warningsFor('host.runs').map((w) => (
          <p key={w} className="launch__warning">
            {w}
          </p>
        ))}
        <div className="launch__target-side">
          <div className="launch__targets" aria-label="Targets">
            {runHost === null ? (
              <p className="launch__hint">Pick a host for runs to see its targets.</p>
            ) : (
              runHost.instances.map((instance) => (
                <div
                  key={instance.providerInstanceId}
                  className="launch__instance"
                  data-not-used={!instance.accountUsable || undefined}
                >
                  <div className="launch__instance-name">
                    {instance.accountLabel}{' '}
                    <span className="launch__hint">
                      <Id>{instance.providerInstanceId}</Id> · {instance.harness}
                      {instance.authKind === 'custom-endpoint' ? ' · custom endpoint' : ''}
                    </span>
                  </div>
                  {/* Disabled with the reason, not hidden: the card says where the mark is undone, and without
                      its model rows it takes no more room than a line. */}
                  {!instance.accountUsable ? (
                    <p className="launch__not-used">
                      This account is marked not used in{' '}
                      <a href={settingsHref}>Settings → Accounts</a>, so it offers no targets.
                    </p>
                  ) : (
                    <>
                      <div className="launch__limit">
                        {instance.limit ? (
                          <LimitSummary limit={instance.limit} />
                        ) : (
                          <span className="launch__hint">No limit report from a runner yet.</span>
                        )}
                      </div>
                      {instance.models.map((m) => {
                        const key = targetKey(instance.providerInstanceId, m.slug);
                        const picked = draft.targets.includes(key);
                        return (
                          <div key={key} className="launch__target">
                            <label>
                              <input
                                type="checkbox"
                                checked={picked}
                                onChange={() => onChange(toggleTarget(draft, key))}
                              />{' '}
                              <Id>{m.slug}</Id> <span className="launch__hint">{m.family}</span>
                            </label>
                            {picked ? effortSelect(instance, m.slug, key) : null}
                          </div>
                        );
                      })}
                      {instance.refusedModels.length > 0 ? (
                        <p className="launch__hint">
                          Not offered: {instance.refusedModels.map((r) => r.slug).join(', ')} (
                          {instance.refusedModels[0]!.reason})
                        </p>
                      ) : null}
                    </>
                  )}
                </div>
              ))
            )}
          </div>
          <Problems messages={problemsFor('targets')} />
          {warningsFor('targets').map((w) => (
            <p key={w} className="launch__warning">
              {w}
            </p>
          ))}
        </div>

        <div
          className="launch__setting"
          data-overridden={draft.override['run.mode'] !== undefined || undefined}
        >
          <label htmlFor="launch-mode">{settingDefinition('run.mode').label}</label>
          <select
            id="launch-mode"
            value={values['run.mode']}
            onChange={(e) => set('run.mode', e.target.value as LaunchSettings['run.mode'])}
          >
            <option value="agentic">Agentic</option>
            <option value="one-shot">One-shot</option>
          </select>
          {source('run.mode')}
        </div>
        <div
          className="launch__setting"
          data-overridden={draft.override['run.repeats'] !== undefined || undefined}
        >
          <label htmlFor="launch-repeats">{settingDefinition('run.repeats').label}</label>
          <input
            id="launch-repeats"
            type="number"
            min={1}
            max={10}
            step={1}
            value={values['run.repeats']}
            onChange={(e) => set('run.repeats', Number(e.target.value))}
          />
          {source('run.repeats')}
          <Problems messages={problemsFor('run.repeats')} />
        </div>
        <div
          className="launch__setting"
          data-overridden={draft.override['run.effort'] !== undefined || undefined}
        >
          <label htmlFor="launch-effort">{settingDefinition('run.effort').label}</label>
          <select
            id="launch-effort"
            value={values['run.effort'] ?? ''}
            onChange={(e) => set('run.effort', e.target.value === '' ? null : e.target.value)}
          >
            <option value="">Provider default</option>
            {[
              ...new Set([
                ...hostEfforts(runHost),
                ...(values['run.effort'] === null ? [] : [values['run.effort']]),
              ]),
            ].map((v) => (
              <option key={v} value={v}>
                {v}
              </option>
            ))}
          </select>
          {source('run.effort')}
          <Problems messages={problemsFor('run.effort')} />
        </div>
        {(['run.webSearch', 'run.subagents'] as const).map((key) => (
          <div
            key={key}
            className="launch__setting"
            data-overridden={draft.override[key] !== undefined || undefined}
          >
            <label htmlFor={`launch-${key}`}>{settingDefinition(key).label}</label>
            <input
              id={`launch-${key}`}
              type="checkbox"
              checked={oneShot ? false : values[key]}
              disabled={oneShot}
              onChange={(e) => set(key, e.target.checked)}
            />
            <span className="launch__source">
              {oneShot ? 'off in one-shot mode' : sourceText(key, draft, data.global, preset)}
              {!oneShot && draft.override[key] !== undefined ? (
                <button type="button" onClick={() => onChange(withoutSetting(draft, base, key))}>
                  Reset
                </button>
              ) : null}
            </span>
          </div>
        ))}
        <div
          className="launch__setting"
          data-overridden={draft.override['run.solidBacking'] !== undefined || undefined}
        >
          <label htmlFor="launch-run.solidBacking">
            {settingDefinition('run.solidBacking').label}
          </label>
          <input
            id="launch-run.solidBacking"
            type="checkbox"
            checked={values['run.solidBacking']}
            onChange={(e) => set('run.solidBacking', e.target.checked)}
          />
          {source('run.solidBacking')}
          <p className="launch__hint launch__solid-backing">
            {values['run.solidBacking']
              ? 'The prompt allows solid colour under the glyphs.'
              : 'The prompt forbids solid colour under the glyphs.'}
            {withoutSolidBacking.length > 0
              ? ` Not for ${withoutSolidBacking.join(', ')}: ${withoutSolidBacking.length === 1 ? 'its' : 'their'} preamble has no such rule, so the prompt says nothing about it.`
              : ''}
          </p>
        </div>
      </fieldset>

      <fieldset>
        <legend>Judges</legend>
        <div className="launch__setting">
          <label htmlFor="launch-judge">Judge this batch</label>
          <input
            id="launch-judge"
            type="checkbox"
            checked={draft.judge}
            onChange={(e) => onChange({ ...draft, judge: e.target.checked })}
          />
          <span className="launch__source">
            {draft.judge ? 'every panel member must resolve' : 'off: the panel need not resolve'}
          </span>
        </div>
        {hostSelect('host.judges')}
        <p className="launch__hint">
          Each panel member resolves to a target on this host: the first of its accounts that offers
          the model. The panel itself is set in <a href={settingsHref}>Settings</a>.
          {draft.judge
            ? ' The batch keeps the resolved judges for when the panel scores it.'
            : ' This batch does not judge, so it launches however the panel below stands.'}
        </p>
        <ul className="launch__panel" aria-label="Judge panel">
          {(preview?.panel ?? []).map((r) => (
            <li key={`${r.member.family}/${r.member.model}`} data-ok={r.ok}>
              <span>
                <MemberText r={r} />
              </span>{' '}
              {r.ok ? (
                <span className="launch__resolved">
                  → {r.judge.accountLabel} on <Id>{r.judge.hostId}</Id> (
                  <Id>{r.judge.providerInstanceId}</Id>, {optionsText(r.judge.options)})
                </span>
              ) : (
                // Not a problem for a batch that does not judge: shown so the panel can be fixed before it does.
                <span className={draft.judge ? 'launch__problem' : 'launch__hint'}>
                  <ProblemText text={r.message} model={r.member.model} />
                </span>
              )}
            </li>
          ))}
        </ul>
      </fieldset>

      <fieldset>
        <legend>Estimate</legend>
        {est ? (
          <>
            <p className="launch__estimate">
              {est.prompts} prompt{est.prompts === 1 ? '' : 's'} × {est.targets} target
              {est.targets === 1 ? '' : 's'} × {est.repeats} repeat{est.repeats === 1 ? '' : 's'} ={' '}
              <strong>
                {est.runs} run{est.runs === 1 ? '' : 's'}
              </strong>
              : {est.workerTurns} worker turn{est.workerTurns === 1 ? '' : 's'}
              {draft.judge ? (
                <>
                  , and {est.judgeRuns} judge run{est.judgeRuns === 1 ? '' : 's'} when the panel
                  scores the batch.
                </>
              ) : (
                ', and no judge runs: the batch does not judge.'
              )}
            </p>
            {est.perAccount.length > 0 ? (
              // Scrolls on its own in the designed themes when the card is narrower than the table
              // (themes/wide.css).
              <div className="launch__accounts-scroll">
                <table className="launch__accounts">
                  <thead>
                    <tr>
                      <th>Account</th>
                      <th>Host</th>
                      <th>Worker turns</th>
                      <th>Judge runs</th>
                      <th>Limit</th>
                      <th>Waits</th>
                    </tr>
                  </thead>
                  <tbody>
                    {est.perAccount.map((a) => (
                      <Fragment key={`${a.hostId}/${a.accountLabel}`}>
                        <tr data-waiting={a.waitingTurns > 0 || undefined}>
                          <td>{a.accountLabel}</td>
                          <td>
                            <Id>{a.hostId}</Id>
                          </td>
                          <td>{a.workerTurns}</td>
                          <td>{a.judgeRuns}</td>
                          <td>
                            {a.limit ? (
                              <LimitSummary limit={a.limit} />
                            ) : (
                              <span className="launch__hint">not reported</span>
                            )}
                          </td>
                          <td className="launch__waits">{waitsText(a)}</td>
                        </tr>
                        {/* The reason gets the table's whole width, under the account it belongs to. */}
                        {a.waitingTurns > 0 && a.wait ? (
                          <tr className="launch__wait-row">
                            <td colSpan={6}>{waitText(a.wait)}</td>
                          </tr>
                        ) : null}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </>
        ) : (
          <p className="launch__hint">
            The estimate appears once the server has checked the batch.
          </p>
        )}
      </fieldset>

      <div className="launch__setting">
        <label htmlFor="launch-note">Note</label>
        <input
          id="launch-note"
          type="text"
          maxLength={200}
          value={draft.note}
          placeholder="optional, shown on the run board"
          onChange={(e) => onChange({ ...draft, note: e.target.value })}
        />
      </div>

      {(preview?.warnings ?? [])
        .filter((w) => !PLACED_WARNINGS.includes(w.field))
        .map((w) => (
          <p key={w.message} className="launch__warning">
            {w.message}
          </p>
        ))}
      <Problems messages={[...general, ...otherFields, ...(launchError ? [launchError] : [])]} />
      {preview && !preview.ok && preview.problems.length > 0 ? (
        <p className="launch__problem">
          The batch cannot be launched until the problems above are fixed.
        </p>
      ) : null}
      <div className="launch__actions">
        <button type="submit" disabled={!ready || launching}>
          {launching
            ? 'Launching…'
            : est && est.runs > 0
              ? `Launch ${est.runs} run${est.runs === 1 ? '' : 's'}`
              : 'Launch'}
        </button>
        {checking ? <span className="launch__hint">Checking…</span> : null}
      </div>
    </form>
  );
}

type Loaded =
  { kind: 'loading' } | { kind: 'ready'; data: LaunchData } | { kind: 'error'; message: string };

const PREVIEW_DELAY_MS = 250;

/** The launch dialog: loads what it needs, previews every change, launches. */
export function LaunchPage() {
  const [state, setState] = useState<Loaded>({ kind: 'loading' });
  const [draft, setDraft] = useState<LaunchDraft>(EMPTY_DRAFT);
  const [preview, setPreview] = useState<LaunchPreview | null>(null);
  // The draft the latest answer (or failed check) belongs to; the dialog is checking while it is not the current one.
  const [checkedDraft, setCheckedDraft] = useState<LaunchDraft | null>(null);
  const [launching, setLaunching] = useState(false);
  const [launchError, setLaunchError] = useState<string | null>(null);
  const previewSeq = useRef(0);
  const checking = state.kind === 'ready' && checkedDraft !== draft;

  useEffect(() => {
    const abort = new AbortController();
    Promise.all(
      [LAUNCH_OPTIONS_PATH, PROMPTS_PATH, PRESETS_PATH, SETTINGS_PATH].map((p) =>
        getJson(p, abort.signal),
      ),
    )
      .then(([options, prompts, presets, settings]) => {
        const failed = [options!, prompts!, presets!, settings!].find((r) => !r.ok);
        if (failed) {
          setState({
            kind: 'error',
            message: errorText(failed, 'The launch dialog could not load. Reload the page.'),
          });
          return;
        }
        setState({
          kind: 'ready',
          data: {
            options: options!.body as LaunchOptions,
            prompts: prompts!.body as PromptSummary[],
            presets: presets!.body as Preset[],
            global: (settings!.body as SettingsView).global,
          },
        });
      })
      .catch(() => {
        if (!abort.signal.aborted) setState({ kind: 'error', message: SERVER_DOWN });
      });
    return () => abort.abort();
  }, []);

  // Every change asks the server again, a moment after the last keystroke; an older answer never wins.
  useEffect(() => {
    if (state.kind !== 'ready') return;
    const seq = ++previewSeq.current;
    const timer = setTimeout(() => {
      postJson(BATCH_PREVIEW_PATH, toRequest(draft))
        .then((res) => {
          if (seq !== previewSeq.current) return;
          if (res.ok) {
            setPreview(res.body as LaunchPreview);
            // A check that failed earlier (server restarting) must not keep its message once one succeeds.
            setLaunchError(null);
          } else setLaunchError(errorText(res, 'The batch could not be checked.'));
        })
        .catch(() => {
          if (seq === previewSeq.current) setLaunchError(SERVER_DOWN);
        })
        .finally(() => {
          if (seq === previewSeq.current) setCheckedDraft(draft);
        });
    }, PREVIEW_DELAY_MS);
    return () => clearTimeout(timer);
  }, [draft, state.kind]);

  async function launch() {
    setLaunching(true);
    setLaunchError(null);
    try {
      const res = await postJson(BATCHES_PATH, toRequest(draft));
      if (res.ok) {
        window.location.hash = boardBatchHref((res.body as LaunchCreated).batchId);
        return;
      }
      const body = res.body as Partial<LaunchPreview> | null;
      if (body && Array.isArray(body.problems)) setPreview(body as LaunchPreview);
      else setLaunchError(errorText(res, 'The batch was not created.'));
    } catch {
      setLaunchError(SERVER_DOWN);
    } finally {
      setLaunching(false);
    }
  }

  return (
    <section className="launch">
      <h2>Launch a batch</h2>
      <p className="launch__intro">
        One run per prompt version, target and repeat, each queued for the runner on the run host.
        The server checks the batch on every change; the estimate shows what it will cost before
        anything starts.
      </p>
      {state.kind === 'loading' && <p role="status">Loading the launch options…</p>}
      {state.kind === 'error' && <p className="launch__problem">{state.message}</p>}
      {state.kind === 'ready' && (
        <LaunchForm
          data={state.data}
          draft={draft}
          preview={preview}
          checking={checking}
          launching={launching}
          launchError={launchError}
          onChange={(next) => {
            setLaunchError(null);
            setDraft(next);
          }}
          onLaunch={() => void launch()}
        />
      )}
    </section>
  );
}
