import { useEffect, useState, type FormEvent } from 'react';
import {
  PRESETS_PATH,
  SETTINGS_PATH,
  SETTING_GROUPS,
  SETTING_GROUP_TITLES,
  SETTING_KEYS,
  defaultSettings,
  keysForScope,
  presetPath,
  resolveSettings,
  settingDefinition,
  type HostOption,
  type Preset,
  type SettingKey,
  type Settings,
  type SettingsErrorBody,
  type SettingsLayer,
  type SettingsProblem,
  type SettingsView,
} from '@artscii/shared/settings';
import {
  deleteJson,
  errorText,
  getJson,
  postJson,
  putJson,
  SERVER_DOWN,
  type ApiResult,
} from '../../api.ts';
import { SETTINGS_COLUMNS, useTwoColumnForms } from '../../themes/layout.ts';
import { AccountsSection } from './AccountsSection.tsx';
import { SettingField } from './SettingField.tsx';
import { TokensSection } from './TokensSection.tsx';
import {
  formatValue,
  groupProblems,
  layerKeys,
  sameValue,
  scopeText,
  withoutKey,
  withValue,
} from './form.ts';
import './SettingsPage.css';

/** The refused fields of a 400, or one general problem with the server's sentence. */
function problemsOf(result: ApiResult, fallback: string): SettingsProblem[] {
  const body = result.body as Partial<SettingsErrorBody> | null;
  if (body && Array.isArray(body.problems) && body.problems.length > 0) return body.problems;
  return [{ key: null, message: errorText(result, fallback) }];
}

function Problems({ messages }: { messages: readonly string[] | undefined }) {
  if (!messages || messages.length === 0) return null;
  return (
    <ul className="settings__problems" role="alert">
      {messages.map((m) => (
        <li key={m}>{m}</li>
      ))}
    </ul>
  );
}

// --- global settings ---

export interface GlobalSettingsFormProps {
  draft: SettingsLayer;
  saved: SettingsLayer;
  hosts: readonly HostOption[];
  problems: readonly SettingsProblem[];
  saving: boolean;
  savedNote: string | null;
  onChange: (next: SettingsLayer) => void;
  onSave: () => void;
}

export function GlobalSettingsForm(props: GlobalSettingsFormProps) {
  const { draft, saved, hosts, problems, saving, savedNote, onChange, onSave } = props;
  const defaults = defaultSettings();
  const values = resolveSettings({ global: draft }).settings;
  const { byKey, general } = groupProblems(problems);
  const dirty = !sameValue(draft, saved);
  const columns = useTwoColumnForms();

  function submit(event: FormEvent) {
    event.preventDefault();
    onSave();
  }

  const groupFieldset = (group: (typeof SETTING_GROUPS)[number]) => (
    <fieldset key={group}>
      <legend>{SETTING_GROUP_TITLES[group]}</legend>
      {SETTING_KEYS.filter((key) => settingDefinition(key).group === group).map((key) => {
        const definition = settingDefinition(key);
        const id = `global-${key}`;
        const overridden = draft[key] !== undefined;
        // The value as stored, not as one-shot mode forces it, so the checkbox shows what was set.
        const value = draft[key] ?? defaults[key];
        const forcedOff =
          (key === 'run.webSearch' || key === 'run.subagents') && values['run.mode'] === 'one-shot';
        return (
          <div
            key={key}
            className="settings__setting"
            data-overridden={overridden || undefined}
            data-invalid={byKey[key] ? true : undefined}
          >
            <label className="settings__label" htmlFor={id}>
              {definition.label}
            </label>
            <div className="settings__value">
              <SettingField
                id={id}
                settingKey={key}
                value={value}
                hosts={hosts}
                onChange={(next) =>
                  onChange(withValue(draft, key, next as Settings[typeof key], defaults[key]))
                }
              />
              {overridden ? (
                <button type="button" onClick={() => onChange(withoutKey(draft, key))}>
                  Reset to default
                </button>
              ) : null}
            </div>
            <p className="settings__hint">
              {definition.help} {forcedOff ? 'Forced off: the run mode is one-shot. ' : ''}
              <span className="settings__meta">
                Default: {formatValue(key, defaults[key])}. {scopeText(key)}.
              </span>
            </p>
            <Problems messages={byKey[key]} />
          </div>
        );
      })}
    </fieldset>
  );
  const [left, right] = SETTINGS_COLUMNS;

  return (
    <form className="settings__form" onSubmit={submit} noValidate>
      {columns ? (
        <>
          <div className="settings__column">{left.map(groupFieldset)}</div>
          <div className="settings__column">{right.map(groupFieldset)}</div>
        </>
      ) : (
        SETTING_GROUPS.map(groupFieldset)
      )}
      <Problems messages={general} />
      <div className="settings__actions">
        <button type="submit" disabled={saving || !dirty}>
          {saving ? 'Saving…' : 'Save global settings'}
        </button>
        {dirty ? (
          <button type="button" disabled={saving} onClick={() => onChange(saved)}>
            Discard changes
          </button>
        ) : null}
        {savedNote ? <span className="settings__saved">{savedNote}</span> : null}
      </div>
    </form>
  );
}

// --- presets ---

const PRESET_KEYS = keysForScope('preset');

interface PresetDraft {
  /** Null for a preset not saved yet. */
  id: string | null;
  name: string;
  settings: SettingsLayer;
}

export interface PresetEditorProps {
  preset: Preset | null;
  draft: PresetDraft;
  global: SettingsLayer;
  hosts: readonly HostOption[];
  problems: readonly SettingsProblem[];
  busy: boolean;
  onChange: (next: PresetDraft) => void;
  onSave: () => void;
  onDelete: () => void;
  onCancel: () => void;
}

export function PresetEditor(props: PresetEditorProps) {
  const { preset, draft, global, hosts, problems, busy, onChange, onSave, onDelete, onCancel } =
    props;
  const base = resolveSettings({ global }).settings;
  const keys = layerKeys(draft.settings);
  const unused = PRESET_KEYS.filter((key) => draft.settings[key] === undefined);
  const { byKey, general } = groupProblems(problems);
  const prefix = `preset-${draft.id ?? 'new'}`;
  const dirty =
    !preset || preset.name !== draft.name || !sameValue(preset.settings, draft.settings);

  function submit(event: FormEvent) {
    event.preventDefault();
    onSave();
  }

  return (
    <form className="settings__preset" onSubmit={submit} noValidate>
      <div className="settings__row">
        <label htmlFor={`${prefix}-name`}>Name</label>
        <input
          id={`${prefix}-name`}
          type="text"
          value={draft.name}
          placeholder="e.g. One-shot sweep"
          onChange={(e) => onChange({ ...draft, name: e.target.value })}
        />
        {preset ? (
          <span className="settings__meta">
            {preset.batchCount === 0
              ? 'not used yet'
              : `used by ${preset.batchCount} batch${preset.batchCount === 1 ? '' : 'es'}`}
          </span>
        ) : null}
      </div>
      {keys.length === 0 ? (
        <p className="settings__hint">No overrides: everything comes from the global settings.</p>
      ) : null}
      {keys.map((key) => {
        const id = `${prefix}-${key}`;
        return (
          <div key={key} className="settings__setting" data-invalid={byKey[key] ? true : undefined}>
            <label className="settings__label" htmlFor={id}>
              {settingDefinition(key).label}
            </label>
            <div className="settings__value">
              <SettingField
                id={id}
                settingKey={key}
                value={draft.settings[key]}
                hosts={hosts}
                onChange={(next) =>
                  onChange({
                    ...draft,
                    settings: withValue(draft.settings, key, next as Settings[typeof key]),
                  })
                }
              />
              <button
                type="button"
                onClick={() => onChange({ ...draft, settings: withoutKey(draft.settings, key) })}
              >
                Remove override
              </button>
            </div>
            <p className="settings__hint">
              <span className="settings__meta">Global: {formatValue(key, base[key])}.</span>
            </p>
            <Problems messages={byKey[key]} />
          </div>
        );
      })}
      {unused.length > 0 ? (
        <div className="settings__row">
          <label htmlFor={`${prefix}-add`}>Override</label>
          <select
            id={`${prefix}-add`}
            value=""
            onChange={(e) => {
              const key = e.target.value as SettingKey;
              if (!key) return;
              onChange({ ...draft, settings: withValue(draft.settings, key, base[key]) });
            }}
          >
            <option value="">Add a setting…</option>
            {unused.map((key) => (
              <option key={key} value={key}>
                {settingDefinition(key).label}
              </option>
            ))}
          </select>
        </div>
      ) : null}
      <Problems messages={[...general, ...(preset?.ignored.map((p) => p.message) ?? [])]} />
      <div className="settings__actions">
        <button type="submit" disabled={busy || !dirty}>
          {preset ? 'Save preset' : 'Create preset'}
        </button>
        {preset ? (
          <button
            type="button"
            disabled={busy || preset.batchCount > 0}
            title={preset.batchCount > 0 ? 'A preset that batches used cannot be deleted.' : ''}
            onClick={onDelete}
          >
            Delete
          </button>
        ) : (
          <button type="button" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

// --- the page ---

type Loaded = { view: SettingsView; presets: Preset[] };

function isView(body: unknown): body is SettingsView {
  return typeof body === 'object' && body !== null && 'global' in body && 'hosts' in body;
}

const toDraft = (p: Preset): PresetDraft => ({ id: p.id, name: p.name, settings: p.settings });

export function SettingsPage() {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<SettingsLayer>({});
  const [problems, setProblems] = useState<SettingsProblem[]>([]);
  const [saving, setSaving] = useState(false);
  const [savedNote, setSavedNote] = useState<string | null>(null);
  const [presetDrafts, setPresetDrafts] = useState<Record<string, PresetDraft>>({});
  const [presetProblems, setPresetProblems] = useState<Record<string, SettingsProblem[]>>({});
  const [busyPreset, setBusyPreset] = useState<string | null>(null);

  useEffect(() => {
    const abort = new AbortController();
    Promise.all([getJson(SETTINGS_PATH, abort.signal), getJson(PRESETS_PATH, abort.signal)])
      .then(([settings, presets]) => {
        if (!settings.ok || !isView(settings.body)) {
          setLoadError(errorText(settings, 'The settings could not be loaded. Reload the page.'));
          return;
        }
        if (!presets.ok || !Array.isArray(presets.body)) {
          setLoadError(errorText(presets, 'The presets could not be loaded. Reload the page.'));
          return;
        }
        const list = presets.body as Preset[];
        setLoaded({ view: settings.body, presets: list });
        setDraft(settings.body.global);
        setPresetDrafts(Object.fromEntries(list.map((p) => [p.id, toDraft(p)])));
      })
      .catch(() => {
        if (!abort.signal.aborted) setLoadError(SERVER_DOWN);
      });
    return () => abort.abort();
  }, []);

  if (loadError) return <p className="settings__problems">{loadError}</p>;
  if (!loaded) return <p>Loading the settings…</p>;
  const { view, presets } = loaded;

  async function saveGlobal() {
    setSaving(true);
    setSavedNote(null);
    try {
      const res = await putJson(SETTINGS_PATH, { values: draft });
      if (res.ok && isView(res.body)) {
        const next = res.body;
        setLoaded((l) => (l ? { ...l, view: next } : l));
        setDraft(next.global);
        setProblems([]);
        setSavedNote('Saved. New batches use these settings; earlier batches keep theirs.');
      } else {
        setProblems(problemsOf(res, 'The settings could not be saved.'));
      }
    } catch {
      setProblems([{ key: null, message: SERVER_DOWN }]);
    } finally {
      setSaving(false);
    }
  }

  function replacePreset(saved: Preset, previousKey: string) {
    setLoaded((l) => {
      if (!l) return l;
      const others = l.presets.filter((p) => p.id !== saved.id);
      return {
        ...l,
        presets: [...others, saved].sort((a, b) => a.name.localeCompare(b.name)),
      };
    });
    setPresetDrafts((d) => {
      const next = { ...d };
      delete next[previousKey];
      next[saved.id] = toDraft(saved);
      return next;
    });
    setPresetProblems((p) => ({ ...p, [previousKey]: [], [saved.id]: [] }));
  }

  async function savePreset(key: string) {
    const presetDraft = presetDrafts[key];
    if (!presetDraft) return;
    setBusyPreset(key);
    try {
      const body = { name: presetDraft.name, settings: presetDraft.settings };
      const res = presetDraft.id
        ? await putJson(presetPath(presetDraft.id), body)
        : await postJson(PRESETS_PATH, body);
      if (res.ok) replacePreset(res.body as Preset, key);
      else
        setPresetProblems((p) => ({
          ...p,
          [key]: problemsOf(res, 'The preset could not be saved.'),
        }));
    } catch {
      setPresetProblems((p) => ({ ...p, [key]: [{ key: null, message: SERVER_DOWN }] }));
    } finally {
      setBusyPreset(null);
    }
  }

  async function removePreset(id: string) {
    setBusyPreset(id);
    try {
      const res = await deleteJson(presetPath(id));
      if (res.ok) {
        setLoaded((l) => (l ? { ...l, presets: l.presets.filter((p) => p.id !== id) } : l));
        setPresetDrafts((d) => {
          const next = { ...d };
          delete next[id];
          return next;
        });
      } else {
        setPresetProblems((p) => ({
          ...p,
          [id]: problemsOf(res, 'The preset could not be deleted.'),
        }));
      }
    } catch {
      setPresetProblems((p) => ({ ...p, [id]: [{ key: null, message: SERVER_DOWN }] }));
    } finally {
      setBusyPreset(null);
    }
  }

  function cancelNew() {
    setPresetDrafts((d) => {
      const next = { ...d };
      delete next['new'];
      return next;
    });
    setPresetProblems((p) => ({ ...p, new: [] }));
  }

  const newDraft = presetDrafts['new'];

  return (
    <div className="settings">
      <h2>Settings</h2>
      <p className="settings__intro">
        A batch runs with the defaults, then these global settings, then its preset, then the
        overrides picked at launch. Each batch keeps a copy of what it ran with, so a change here
        never rewrites earlier results.
      </p>
      <Problems messages={view.ignored.map((p) => p.message)} />

      <section aria-labelledby="settings-global">
        <h3 id="settings-global">Global settings</h3>
        <GlobalSettingsForm
          draft={draft}
          saved={view.global}
          hosts={view.hosts}
          problems={problems}
          saving={saving}
          savedNote={savedNote}
          onChange={(next) => {
            setDraft(next);
            setSavedNote(null);
          }}
          onSave={() => void saveGlobal()}
        />
      </section>

      <section aria-labelledby="settings-presets">
        <h3 id="settings-presets">Presets</h3>
        <p className="settings__hint">
          A preset overrides some settings for one kind of batch. It can set runs, hosts, judges and
          the loop; the rest is global only.
        </p>
        {presets.map((preset) => {
          const presetDraft = presetDrafts[preset.id] ?? toDraft(preset);
          return (
            <PresetEditor
              key={preset.id}
              preset={preset}
              draft={presetDraft}
              global={view.global}
              hosts={view.hosts}
              problems={presetProblems[preset.id] ?? []}
              busy={busyPreset === preset.id}
              onChange={(next) => setPresetDrafts((d) => ({ ...d, [preset.id]: next }))}
              onSave={() => void savePreset(preset.id)}
              onDelete={() => void removePreset(preset.id)}
              onCancel={() => undefined}
            />
          );
        })}
        {newDraft ? (
          <PresetEditor
            preset={null}
            draft={newDraft}
            global={view.global}
            hosts={view.hosts}
            problems={presetProblems['new'] ?? []}
            busy={busyPreset === 'new'}
            onChange={(next) => setPresetDrafts((d) => ({ ...d, new: next }))}
            onSave={() => void savePreset('new')}
            onDelete={() => undefined}
            onCancel={cancelNew}
          />
        ) : (
          <button
            type="button"
            onClick={() =>
              setPresetDrafts((d) => ({ ...d, new: { id: null, name: '', settings: {} } }))
            }
          >
            New preset
          </button>
        )}
      </section>

      {/* Before the tokens: the designed themes lay out the last section on the page (themes/wide.css). */}
      <AccountsSection />

      <TokensSection />
    </div>
  );
}
