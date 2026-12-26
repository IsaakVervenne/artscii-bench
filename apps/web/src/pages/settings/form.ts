// Pure helpers of the settings page, kept apart from the components so they can be tested without a DOM.
import {
  SETTING_KEYS,
  settingDefinition,
  type HoldoutJudge,
  type JudgeMember,
  type SettingKey,
  type Settings,
  type SettingsLayer,
  type SettingsProblem,
} from '@artscii/shared/settings';

/** Values are plain JSON, so comparing their JSON is enough. Key order is fixed by the schemas. */
export function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Sets one key of a layer. In the global layer a value equal to the default drops the override, so the
 * stored layer holds only what differs and a changed default still reaches untouched settings.
 */
export function withValue<K extends SettingKey>(
  layer: SettingsLayer,
  key: K,
  value: Settings[K],
  dropWhenEqualTo?: Settings[K],
): SettingsLayer {
  const next: SettingsLayer = { ...layer };
  if (dropWhenEqualTo !== undefined && sameValue(value, dropWhenEqualTo)) delete next[key];
  else next[key] = value;
  return next;
}

export function withoutKey(layer: SettingsLayer, key: SettingKey): SettingsLayer {
  const next: SettingsLayer = { ...layer };
  delete next[key];
  return next;
}

/** The keys of a layer in definition order, so a preset lists its overrides like the global form. */
export function layerKeys(layer: SettingsLayer): SettingKey[] {
  return SETTING_KEYS.filter((key) => layer[key] !== undefined);
}

/** Splits problems into the ones a field shows and the ones the form shows at the top. */
export function groupProblems(problems: readonly SettingsProblem[]): {
  byKey: Partial<Record<SettingKey, string[]>>;
  general: string[];
} {
  const byKey: Partial<Record<SettingKey, string[]>> = {};
  const general: string[] = [];
  for (const problem of problems) {
    if (problem.key) (byKey[problem.key] ??= []).push(problem.message);
    else general.push(problem.message);
  }
  return { byKey, general };
}

export function parseAccounts(text: string): string[] {
  return text
    .split(',')
    .map((a) => a.trim())
    .filter(Boolean);
}

export function formatMember(member: JudgeMember): string {
  return `${member.model} ${member.level} on ${member.accounts.join(' or ')}`;
}

function formatHoldout(judge: HoldoutJudge): string {
  return judge.kind === 'human' ? 'you (human)' : formatMember(judge);
}

/** A value as one short line, for "default: …" hints and the preset summary. */
export function formatValue(key: SettingKey, value: unknown): string {
  const definition = settingDefinition(key);
  const input = definition.input;
  switch (input.kind) {
    case 'enum':
      return input.options.find((o) => o.value === value)?.label ?? String(value);
    case 'boolean':
      return value ? 'on' : 'off';
    case 'number':
      return input.unit ? `${String(value)} ${input.unit}` : String(value);
    case 'host':
      return value === null ? 'chosen at each launch' : String(value);
    case 'effort':
      return value === null ? 'provider default' : String(value);
    case 'accounts':
      return (value as string[]).length > 0 ? (value as string[]).join(', ') : 'none';
    case 'panel':
      return (value as JudgeMember[]).map(formatMember).join('; ');
    case 'holdout':
      return formatHoldout(value as HoldoutJudge);
  }
}

const SCOPE_TEXT: Record<string, string> = {
  'global,preset,batch': 'Also per preset and per batch',
  'global,preset': 'Also per preset',
  global: 'Global only',
};

export function scopeText(key: SettingKey): string {
  const scopes = settingDefinition(key).scopes.join(',');
  return SCOPE_TEXT[scopes] ?? scopes;
}
