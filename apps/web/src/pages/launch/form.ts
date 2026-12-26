// The launch dialog's state and the pure steps between it and a launch request.
import type { LaunchRequest, LaunchSettings } from '@artscii/shared/batches';
import { LAUNCH_SETTING_KEYS } from '@artscii/shared/batches';
import { parseVersionLabel } from '@artscii/shared/prompts';
import { resolveSettings, type Preset, type SettingsLayer } from '@artscii/shared/settings';

export type LaunchKey = keyof LaunchSettings;

export interface LaunchDraft {
  presetId: string | null;
  /** Only the batch settings changed from what the preset gives. */
  override: Partial<LaunchSettings>;
  /** Prompt version labels, `tulip-bloom@v1`. */
  prompts: string[];
  /** `<providerInstanceId>/<model>` on the run host. */
  targets: string[];
  /**
   * A target's own reasoning effort, by target key: a level or `option=value`, or null for the provider's
   * default. A picked target without an entry takes the batch's effort (`run.effort`).
   */
  efforts: Record<string, string | null>;
  /** Whether the judge panel scores this batch; only then must every member resolve. Off by default. */
  judge: boolean;
  note: string;
}

export const EMPTY_DRAFT: LaunchDraft = {
  presetId: null,
  override: {},
  prompts: [],
  targets: [],
  efforts: {},
  judge: false,
  note: '',
};

export function targetKey(providerInstanceId: string, model: string): string {
  return `${providerInstanceId}/${model}`;
}

/** What the batch settings are before this batch's overrides: defaults ← global ← preset. */
export function baseSettings(global: SettingsLayer, preset: Preset | null): LaunchSettings {
  const resolved = resolveSettings({ global, preset: preset?.settings ?? null }).settings;
  return Object.fromEntries(LAUNCH_SETTING_KEYS.map((k) => [k, resolved[k]])) as LaunchSettings;
}

export function draftValues(base: LaunchSettings, draft: LaunchDraft): LaunchSettings {
  return { ...base, ...draft.override };
}

/** Sets one batch value; a value equal to what the preset gives is no override. */
export function withSetting<K extends LaunchKey>(
  draft: LaunchDraft,
  base: LaunchSettings,
  key: K,
  value: LaunchSettings[K],
): LaunchDraft {
  const override = { ...draft.override };
  if (value === base[key]) delete override[key];
  else override[key] = value;
  // Targets belong to one host; a new run host starts with none picked.
  const newHost = key === 'host.runs' && value !== draftValues(base, draft)['host.runs'];
  return {
    ...draft,
    override,
    targets: newHost ? [] : draft.targets,
    efforts: newHost ? {} : draft.efforts,
  };
}

export function withoutSetting(
  draft: LaunchDraft,
  base: LaunchSettings,
  key: LaunchKey,
): LaunchDraft {
  return withSetting(draft, base, key, base[key]);
}

export function toggle(list: readonly string[], item: string): string[] {
  return list.includes(item) ? list.filter((x) => x !== item) : [...list, item];
}

/** Picks or drops a target; a dropped target forgets its own effort. */
export function toggleTarget(draft: LaunchDraft, key: string): LaunchDraft {
  const targets = toggle(draft.targets, key);
  if (targets.includes(key)) return { ...draft, targets };
  const efforts = { ...draft.efforts };
  delete efforts[key];
  return { ...draft, targets, efforts };
}

/** Sets a target's own effort; `undefined` goes back to the batch's effort. */
export function withTargetEffort(
  draft: LaunchDraft,
  key: string,
  effort: string | null | undefined,
): LaunchDraft {
  const efforts = { ...draft.efforts };
  if (effort === undefined) delete efforts[key];
  else efforts[key] = effort;
  return { ...draft, efforts };
}

/** Where a value shown in the dialog comes from, in words. */
export function sourceText(
  key: LaunchKey,
  draft: LaunchDraft,
  global: SettingsLayer,
  preset: Preset | null,
): string {
  if (draft.override[key] !== undefined) return 'set for this batch';
  if (preset && preset.settings[key] !== undefined) return `from preset "${preset.name}"`;
  if (global[key] !== undefined) return 'from the global settings';
  return 'default';
}

export function toRequest(draft: LaunchDraft): LaunchRequest {
  return {
    presetId: draft.presetId,
    override: draft.override,
    prompts: draft.prompts.flatMap((label) => {
      const parsed = parseVersionLabel(label);
      return parsed ? [parsed] : [];
    }),
    targets: draft.targets.map((key) => {
      const at = key.indexOf('/');
      const target = { providerInstanceId: key.slice(0, at), model: key.slice(at + 1) };
      return Object.hasOwn(draft.efforts, key)
        ? { ...target, effort: draft.efforts[key] ?? null }
        : target;
    }),
    note: draft.note.trim() || null,
    judge: draft.judge,
  };
}
