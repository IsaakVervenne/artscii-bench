// Settings, presets and the resolved snapshot every batch stores.
//
// Every setting has its default here, so a fresh database with no `setting` rows works. Values resolve in
// layers: defaults ← global settings ← preset ← batch override. A layer may only set the keys its scope
// allows; the plan's "Scope" column decides which.
import { z } from 'zod';
import { MODES } from './prompts.ts';
import { FAMILIES } from './runs.ts';

export const SETTINGS_PATH = '/api/settings';
export const PRESETS_PATH = '/api/presets';
export function presetPath(id: string): string {
  return `${PRESETS_PATH}/${encodeURIComponent(id)}`;
}

export const SCOPES = ['global', 'preset', 'batch'] as const;
export type Scope = (typeof SCOPES)[number];

export const SETTING_GROUPS = [
  'runs',
  'hosts',
  'judges',
  'headline',
  'limits',
  'loop',
  'timeouts',
  'calibration',
] as const;
export type SettingGroup = (typeof SETTING_GROUPS)[number];

export const SETTING_GROUP_TITLES: Record<SettingGroup, string> = {
  runs: 'Runs',
  hosts: 'Hosts',
  judges: 'Judges',
  headline: 'Headline score',
  limits: 'Limit thresholds',
  loop: 'Iteration loop',
  timeouts: 'Turn timeouts',
  calibration: 'AI judge calibration',
};

// --- value schemas ---

/**
 * An account as the user labels it in ArtSCII (`account.label`), such as `Claude 1`. Not a provider instance id:
 * those mean different accounts on different T3 servers (AGENTS.md).
 */
export const accountLabelSchema = z
  .string()
  .trim()
  .min(1, 'an account label cannot be empty')
  .max(40, 'keep an account label under 40 characters');

const accountListSchema = z
  .array(accountLabelSchema)
  .max(12, 'list at most 12 accounts')
  .refine((list) => new Set(list).size === list.length, 'an account is listed twice');

/**
 * One AI judge. The member resolves to a target on the judge host at launch: the first
 * listed account that offers `model` with this `family`. `level` is the reasoning level; the adapter maps it
 * to the instance's own option (`effort` on Claude, `thought_level` on Antigravity).
 */
export const judgeMemberSchema = z.strictObject({
  family: z.enum(FAMILIES),
  model: z
    .string()
    .trim()
    .min(1, 'name the model, e.g. claude-opus-5-5')
    .max(80, 'keep the model name under 80 characters'),
  level: z
    .string()
    .trim()
    .min(1, 'name the reasoning level, e.g. high')
    .max(32, 'keep the reasoning level under 32 characters'),
  accounts: accountListSchema.refine(
    (list) => list.length > 0,
    'list at least one account, e.g. Claude 1',
  ),
});
export type JudgeMember = z.infer<typeof judgeMemberSchema>;

export const holdoutJudgeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('human') }),
  judgeMemberSchema.extend({ kind: z.literal('model') }),
]);
export type HoldoutJudge = z.infer<typeof holdoutJudgeSchema>;

/** A host id from the `host` table, or null: choose the host each time at launch. */
const hostSchema = z.string().trim().min(1).max(80).nullable();

const percent = z
  .int('use a whole number')
  .min(0, 'use a percentage from 0 to 100')
  .max(100, 'use a percentage from 0 to 100');

function wholeNumber(min: number, max: number) {
  const message = `use a whole number from ${min} to ${max}`;
  return z.int(message).min(min, message).max(max, message);
}

function decimal(min: number, max: number) {
  const message = `use a number from ${min} to ${max}`;
  return z.number(message).min(min, message).max(max, message);
}

export const SAME_FAMILY_POLICIES = ['include-flagged', 'exclude'] as const;
export const HEADLINE_SOURCES = ['human-then-ai', 'human-only', 'ai-only'] as const;

// Values are plain JSON, and the shared package has no DOM or Node lib for structuredClone.
function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

// --- definitions ---

/** How the settings page edits a value. */
export type SettingInput =
  | { kind: 'enum'; options: readonly { value: string; label: string }[] }
  | { kind: 'boolean' }
  | { kind: 'number'; min: number; max: number; step: number; unit?: string }
  | { kind: 'host' }
  /** A reasoning effort as free text; empty is the provider's default. */
  | { kind: 'effort' }
  | { kind: 'accounts' }
  | { kind: 'panel' }
  | { kind: 'holdout' };

export interface SettingDefinition<S extends z.ZodType = z.ZodType> {
  group: SettingGroup;
  label: string;
  help: string;
  schema: S;
  default: z.output<S>;
  /** Where the value may be set. `global` is always there: the global value is the base of every batch. */
  scopes: readonly Scope[];
  input: SettingInput;
}

function define<S extends z.ZodType>(definition: SettingDefinition<S>): SettingDefinition<S> {
  return definition;
}

const ALL_SCOPES = ['global', 'preset', 'batch'] as const;
const GLOBAL_AND_PRESET = ['global', 'preset'] as const;
const GLOBAL_ONLY = ['global'] as const;

export const SETTING_DEFINITIONS = {
  'run.mode': define({
    group: 'runs',
    label: 'Run mode',
    help: 'Agentic runs may use tools; one-shot runs use none and have their own leaderboard.',
    schema: z.enum(MODES),
    default: 'agentic',
    scopes: ALL_SCOPES,
    input: {
      kind: 'enum',
      options: [
        { value: 'agentic', label: 'Agentic' },
        { value: 'one-shot', label: 'One-shot' },
      ],
    },
  }),
  'run.webSearch': define({
    group: 'runs',
    label: 'Web search',
    help: 'Allowed in agentic mode. Always off in one-shot mode, whatever this says.',
    schema: z.boolean(),
    default: true,
    scopes: ALL_SCOPES,
    input: { kind: 'boolean' },
  }),
  'run.subagents': define({
    group: 'runs',
    label: 'Subagents',
    help: 'Runs that used subagents anyway are flagged. Always off in one-shot mode.',
    schema: z.boolean(),
    default: false,
    scopes: ALL_SCOPES,
    input: { kind: 'boolean' },
  }),
  'run.solidBacking': define({
    group: 'runs',
    label: 'Solid backing',
    help:
      'Allow solid colour under the glyphs, such as a fill per cell or stretched full blocks. Off, the prompt ' +
      'forbids it. Only prompts on preamble v2 or later have this rule; v1 prompts say nothing about it.',
    schema: z.boolean(),
    default: false,
    scopes: ALL_SCOPES,
    input: { kind: 'boolean' },
  }),
  'run.repeats': define({
    group: 'runs',
    label: 'Repeats',
    help: 'Runs per prompt and target. 3 for a benchmark, 1 for a quick look.',
    schema: wholeNumber(1, 10),
    default: 3,
    scopes: ALL_SCOPES,
    input: { kind: 'number', min: 1, max: 10, step: 1 },
  }),
  'run.effort': define({
    group: 'runs',
    label: 'Reasoning effort',
    help:
      "Every target's reasoning effort, unless the launch sets one for a target: a level such as high, or " +
      "option=value such as thought_level=low. Empty: the provider's default. Results at different efforts are " +
      'shown apart.',
    schema: z
      .string()
      .trim()
      .min(1, 'name the effort, e.g. high, or leave it empty for the provider default')
      .max(64, 'keep the effort under 64 characters')
      .nullable(),
    default: null,
    scopes: ALL_SCOPES,
    input: { kind: 'effort' },
  }),
  'host.runs': define({
    group: 'hosts',
    label: 'Host for runs',
    help: 'The T3 host that runs the models. Empty: choose it at each launch.',
    schema: hostSchema,
    default: null,
    scopes: ALL_SCOPES,
    input: { kind: 'host' },
  }),
  'host.judges': define({
    group: 'hosts',
    label: 'Host for judges',
    help: 'The T3 host that runs the AI judges. Empty: choose it at each launch.',
    schema: hostSchema,
    default: null,
    scopes: ALL_SCOPES,
    input: { kind: 'host' },
  }),
  'judge.panel': define({
    group: 'judges',
    label: 'Judge panel',
    help: 'Each member resolves to a target on the judge host: the first listed account that offers the model.',
    schema: z
      .array(judgeMemberSchema)
      .min(1, 'the panel needs at least one member')
      .max(4, 'the panel has at most 4 members'),
    default: [
      {
        family: 'claude',
        model: 'claude-opus-5-5',
        level: 'high',
        accounts: ['Claude 1', 'Claude 2'],
      },
      { family: 'gemini', model: 'gemini-4-neon', level: 'high', accounts: ['Antigravity'] },
    ],
    scopes: GLOBAL_AND_PRESET,
    input: { kind: 'panel' },
  }),
  'judge.holdout': define({
    group: 'judges',
    label: 'Held-out loop judge',
    help: 'Scores round 0 and the final round of a loop. Not a panel member; can be you.',
    schema: holdoutJudgeSchema,
    default: {
      kind: 'model',
      family: 'claude',
      model: 'claude-sonnet-5-5',
      level: 'high',
      accounts: ['Claude 1'],
    },
    scopes: GLOBAL_AND_PRESET,
    input: { kind: 'holdout' },
  }),
  'judge.reservedAccounts': define({
    group: 'judges',
    label: 'Accounts kept free',
    help: 'Never used for judges, so they stay free for other work.',
    schema: accountListSchema,
    default: [],
    scopes: GLOBAL_ONLY,
    input: { kind: 'accounts' },
  }),
  'judge.sameFamily': define({
    group: 'judges',
    label: 'Same-family judges',
    help: 'A judge scoring a model of its own family.',
    schema: z.enum(SAME_FAMILY_POLICIES),
    default: 'include-flagged',
    scopes: GLOBAL_ONLY,
    input: {
      kind: 'enum',
      options: [
        { value: 'include-flagged', label: 'Included and flagged' },
        { value: 'exclude', label: 'Left out' },
      ],
    },
  }),
  'headline.source': define({
    group: 'headline',
    label: 'Headline score',
    help: 'Arena ratings always stay separate; scores are never blended.',
    schema: z.enum(HEADLINE_SOURCES),
    default: 'human-then-ai',
    scopes: GLOBAL_ONLY,
    input: {
      kind: 'enum',
      options: [
        { value: 'human-then-ai', label: 'Human first, calibrated AI as fallback' },
        { value: 'human-only', label: 'Human only' },
        { value: 'ai-only', label: 'Calibrated AI only' },
      ],
    },
  }),
  'headline.minHumanScores': define({
    group: 'headline',
    label: 'Human scores needed',
    help: 'Below this many human scores, the headline falls back to the calibrated AI score.',
    schema: wholeNumber(1, 50),
    default: 3,
    scopes: GLOBAL_ONLY,
    input: { kind: 'number', min: 1, max: 50, step: 1 },
  }),
  'limits.noNew5hPct': define({
    group: 'limits',
    label: 'NO-NEW at 5 h usage',
    help: 'No new runs on an account at or above this share of its 5-hour limit.',
    schema: percent,
    default: 60,
    scopes: GLOBAL_ONLY,
    input: { kind: 'number', min: 0, max: 100, step: 1, unit: '%' },
  }),
  'limits.noNewWeekPct': define({
    group: 'limits',
    label: 'NO-NEW at week usage',
    help: 'No new runs on an account at or above this share of its weekly limit.',
    schema: percent,
    default: 90,
    scopes: GLOBAL_ONLY,
    input: { kind: 'number', min: 0, max: 100, step: 1, unit: '%' },
  }),
  'limits.save5hPct': define({
    group: 'limits',
    label: 'SAVE at 5 h usage',
    help: 'Running turns finish, loops pause before their next round.',
    schema: percent,
    default: 90,
    scopes: GLOBAL_ONLY,
    input: { kind: 'number', min: 0, max: 100, step: 1, unit: '%' },
  }),
  'limits.saveWeekPct': define({
    group: 'limits',
    label: 'SAVE at week usage',
    help: 'Running turns finish, loops pause before their next round.',
    schema: percent,
    default: 98,
    scopes: GLOBAL_ONLY,
    input: { kind: 'number', min: 0, max: 100, step: 1, unit: '%' },
  }),
  'limits.staleAfterMin': define({
    group: 'limits',
    label: 'Limit data stale after',
    help: 'Older limit data counts as NO-NEW.',
    schema: wholeNumber(1, 240),
    default: 15,
    scopes: GLOBAL_ONLY,
    input: { kind: 'number', min: 1, max: 240, step: 1, unit: 'min' },
  }),
  'limits.unknownDailyCap': define({
    group: 'limits',
    label: 'Daily turn cap without limit data',
    help: 'Turns per target in any 24 hours on accounts that report no limits (Antigravity, DeepSeek). A run and each of its follow-ups is one turn.',
    schema: wholeNumber(0, 1000),
    // 10 runs of about 3 turns each (a worker turn plus follow-ups or loop rounds), the old cap in turns.
    default: 30,
    scopes: GLOBAL_ONLY,
    input: { kind: 'number', min: 0, max: 1000, step: 1, unit: 'turns' },
  }),
  'loop.maxRounds': define({
    group: 'loop',
    label: 'Rounds',
    help: 'A loop stops after this many follow-up rounds.',
    schema: wholeNumber(1, 10),
    default: 3,
    scopes: GLOBAL_AND_PRESET,
    input: { kind: 'number', min: 1, max: 10, step: 1 },
  }),
  'loop.minGainPoints': define({
    group: 'loop',
    label: 'Stop below a gain of',
    help: 'A loop also stops at the first round whose panel score gains less than this.',
    schema: decimal(0, 100),
    default: 3,
    scopes: GLOBAL_AND_PRESET,
    input: { kind: 'number', min: 0, max: 100, step: 0.5, unit: 'points' },
  }),
  'timeouts.agenticMin': define({
    group: 'timeouts',
    label: 'Agentic turn',
    help: 'An agentic turn still running after this is interrupted.',
    schema: wholeNumber(1, 240),
    default: 30,
    scopes: GLOBAL_ONLY,
    input: { kind: 'number', min: 1, max: 240, step: 1, unit: 'min' },
  }),
  'timeouts.oneShotMin': define({
    group: 'timeouts',
    label: 'One-shot turn',
    help: 'A one-shot turn still running after this is interrupted.',
    schema: wholeNumber(1, 240),
    default: 10,
    scopes: GLOBAL_ONLY,
    input: { kind: 'number', min: 1, max: 240, step: 1, unit: 'min' },
  }),
  'timeouts.judgeMin': define({
    group: 'timeouts',
    label: 'Judge turn',
    help: 'A judge turn still running after this is interrupted.',
    schema: wholeNumber(1, 240),
    default: 10,
    scopes: GLOBAL_ONLY,
    input: { kind: 'number', min: 1, max: 240, step: 1, unit: 'min' },
  }),
  'timeouts.approvalGraceMin': define({
    group: 'timeouts',
    label: 'Approval grace',
    help: 'How long a turn waiting for an approval may sit before it counts as needs-approval.',
    schema: wholeNumber(0, 60),
    default: 2,
    scopes: GLOBAL_ONLY,
    input: { kind: 'number', min: 0, max: 60, step: 1, unit: 'min' },
  }),
  'calibration.minOutputs': define({
    group: 'calibration',
    label: 'Outputs needed',
    help: 'An AI judge counts as calibrated after this many outputs scored by both it and you.',
    schema: wholeNumber(2, 1000),
    default: 20,
    scopes: GLOBAL_ONLY,
    input: { kind: 'number', min: 2, max: 1000, step: 1 },
  }),
  'calibration.minSpearman': define({
    group: 'calibration',
    label: 'Spearman threshold',
    help: 'The rank correlation with your scores an AI judge needs to count as calibrated.',
    schema: decimal(0, 1),
    default: 0.5,
    scopes: GLOBAL_ONLY,
    input: { kind: 'number', min: 0, max: 1, step: 0.05 },
  }),
} as const;

type Definitions = typeof SETTING_DEFINITIONS;
export type SettingKey = keyof Definitions;
export type Settings = { -readonly [K in SettingKey]: z.output<Definitions[K]['schema']> };
/** A partial set of values: one layer (global settings, a preset, a batch override). */
export type SettingsLayer = Partial<Settings>;

export const SETTING_KEYS = Object.keys(SETTING_DEFINITIONS) as SettingKey[];

export function isSettingKey(key: string): key is SettingKey {
  return Object.hasOwn(SETTING_DEFINITIONS, key);
}

export function settingDefinition(key: SettingKey): SettingDefinition {
  return SETTING_DEFINITIONS[key] as SettingDefinition;
}

export function keysForScope(scope: Scope): SettingKey[] {
  return SETTING_KEYS.filter((key) => settingDefinition(key).scopes.includes(scope));
}

/** A fresh copy of the defaults, so a caller can change it without changing the next caller's. */
export function defaultSettings(): Settings {
  return cloneJson(
    Object.fromEntries(SETTING_KEYS.map((key) => [key, settingDefinition(key).default])),
  ) as Settings;
}

// --- validation ---

/** What is wrong and what to do about it. `key` is null for a problem not tied to one setting. */
export interface SettingsProblem {
  key: SettingKey | null;
  message: string;
}

const SCOPE_NAMES: Record<Scope, string> = {
  global: 'the global settings',
  preset: 'a preset',
  batch: 'a batch override',
};

function whereAllowed(definition: SettingDefinition): string {
  return definition.scopes.map((s) => SCOPE_NAMES[s]).join(' or ');
}

function issueText(issues: z.ZodError['issues']): string {
  return issues
    .map((issue) => {
      const at = issue.path.map((p) => (typeof p === 'number' ? `#${p + 1}` : String(p))).join(' ');
      return at ? `${at}: ${issue.message}` : issue.message;
    })
    .join('; ');
}

export type LayerResult =
  { ok: true; layer: SettingsLayer } | { ok: false; problems: SettingsProblem[] };

/**
 * Parses one layer for `scope`: refuses unknown keys, keys the scope may not set and invalid values, each with
 * a sentence that says what to fix. Contradictions inside the layer (one-shot with web search) fail too.
 */
export function parseLayer(scope: Scope, input: unknown): LayerResult {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return {
      ok: false,
      problems: [
        { key: null, message: 'Send the settings as an object of setting keys and values.' },
      ],
    };
  }
  const problems: SettingsProblem[] = [];
  const layer: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!isSettingKey(key)) {
      problems.push({
        key: null,
        message: `There is no setting "${key}". Reload the page: the list of settings may have changed.`,
      });
      continue;
    }
    const definition = settingDefinition(key);
    if (!definition.scopes.includes(scope)) {
      problems.push({
        key,
        message: `${definition.label} can only be set in ${whereAllowed(definition)}. Remove it from ${SCOPE_NAMES[scope]}.`,
      });
      continue;
    }
    const parsed = definition.schema.safeParse(value);
    if (!parsed.success) {
      problems.push({ key, message: `${definition.label}: ${issueText(parsed.error.issues)}.` });
      continue;
    }
    layer[key] = parsed.data;
  }
  if (problems.length === 0) problems.push(...checkLayer(layer as SettingsLayer));
  return problems.length > 0
    ? { ok: false, problems }
    : { ok: true, layer: layer as SettingsLayer };
}

/** Contradictions inside one layer. Across layers, the one-shot rule simply wins (see `resolveSettings`). */
export function checkLayer(layer: SettingsLayer): SettingsProblem[] {
  const problems: SettingsProblem[] = [];
  if (layer['run.mode'] === 'one-shot') {
    for (const key of ['run.webSearch', 'run.subagents'] as const) {
      if (layer[key] === true) {
        problems.push({
          key,
          message: `${settingDefinition(key).label} is always off in one-shot mode. Turn it off, remove it here, or pick agentic mode.`,
        });
      }
    }
  }
  return problems;
}

const memberName = (m: { family: string; model: string }) => `${m.model} (${m.family})`;

/** Checks that need the whole resolved set, because the values can come from different layers. */
export function checkResolved(settings: Settings): SettingsProblem[] {
  const problems: SettingsProblem[] = [];
  const reserved = new Set(settings['judge.reservedAccounts']);

  for (const [noNew, save, window] of [
    ['limits.noNew5hPct', 'limits.save5hPct', '5-hour'],
    ['limits.noNewWeekPct', 'limits.saveWeekPct', 'weekly'],
  ] as const) {
    if (settings[noNew] > settings[save]) {
      problems.push({
        key: noNew,
        message: `The ${window} NO-NEW threshold (${settings[noNew]} %) is above the SAVE threshold (${settings[save]} %). Lower NO-NEW or raise SAVE: an account stops taking new runs before it starts saving.`,
      });
    }
  }

  const panel = settings['judge.panel'];
  const seen = new Set<string>();
  for (const member of panel) {
    const id = `${member.family}/${member.model}`;
    if (seen.has(id)) {
      problems.push({
        key: 'judge.panel',
        message: `The panel lists ${memberName(member)} twice. Remove one, or pick a different model.`,
      });
    }
    seen.add(id);
    for (const account of member.accounts) {
      if (reserved.has(account)) {
        problems.push({
          key: 'judge.panel',
          message: `Panel member ${memberName(member)} uses ${account}, which is kept free. Pick another account, or remove ${account} from "${settingDefinition('judge.reservedAccounts').label}".`,
        });
      }
    }
  }

  const holdout = settings['judge.holdout'];
  if (holdout.kind === 'model') {
    if (seen.has(`${holdout.family}/${holdout.model}`)) {
      problems.push({
        key: 'judge.holdout',
        message: `The held-out judge ${memberName(holdout)} is also on the panel. Pick a model outside the panel, or yourself: the held-out score is only honest from a judge the worker never adapted to.`,
      });
    }
    for (const account of holdout.accounts) {
      if (reserved.has(account)) {
        problems.push({
          key: 'judge.holdout',
          message: `The held-out judge uses ${account}, which is kept free. Pick another account, or remove ${account} from "${settingDefinition('judge.reservedAccounts').label}".`,
        });
      }
    }
  }
  return problems;
}

// --- resolution ---

/** Where a resolved value came from. `one-shot` marks a flag that one-shot mode forced off. */
export type SettingSource = Scope | 'default' | 'one-shot';

export interface SettingsLayers {
  global?: SettingsLayer | null;
  preset?: SettingsLayer | null;
  batch?: SettingsLayer | null;
}

export interface ResolvedSettings {
  settings: Settings;
  sources: Record<SettingKey, SettingSource>;
}

/**
 * Defaults ← global settings ← preset ← batch override. Pure. A key a layer's scope may not set is skipped,
 * so a stale row never overrides more than its scope allows. One-shot mode forces web search and subagents
 * off, whichever layer set them.
 */
export function resolveSettings(layers: SettingsLayers): ResolvedSettings {
  const settings = defaultSettings() as Record<SettingKey, unknown>;
  const sources = Object.fromEntries(SETTING_KEYS.map((k) => [k, 'default'])) as Record<
    SettingKey,
    SettingSource
  >;
  for (const scope of SCOPES) {
    const layer = layers[scope];
    if (!layer) continue;
    for (const key of SETTING_KEYS) {
      if (layer[key] === undefined || !settingDefinition(key).scopes.includes(scope)) continue;
      settings[key] = cloneJson(layer[key]);
      sources[key] = scope;
    }
  }
  const resolved = settings as Settings;
  if (resolved['run.mode'] === 'one-shot') {
    for (const key of ['run.webSearch', 'run.subagents'] as const) {
      if (resolved[key]) {
        resolved[key] = false;
        sources[key] = 'one-shot';
      }
    }
  }
  return { settings: resolved, sources };
}

// --- batch snapshot ---

export const SETTINGS_SNAPSHOT_FORMAT = 1;

/**
 * What `batch.settings_json` holds for every batch, manual ones included: the resolved values, where each
 * came from, and the preset as it was named then. A later settings or preset change never touches it. Manual
 * the first stored batches keep an older shape without `format`; a reader checks `format` first.
 */
export interface BatchSettingsSnapshot extends ResolvedSettings {
  format: typeof SETTINGS_SNAPSHOT_FORMAT;
  resolvedAt: string;
  preset: { id: string; name: string } | null;
  /** The batch's own overrides as given, so the launch can be repeated. */
  override: SettingsLayer;
}

// --- API ---

export interface HostOption {
  id: string;
  name: string;
  kind: string;
}

/** `GET /api/settings` and the answer to `PUT /api/settings`. */
export interface SettingsView {
  /** The stored global layer: only the settings that differ from their default. */
  global: SettingsLayer;
  /** Stored rows that no longer parse; they are left out until saved again. */
  ignored: SettingsProblem[];
  hosts: HostOption[];
}

/** `PUT /api/settings`: the whole global layer. A key left out goes back to its default. */
export const settingsUpdateSchema = z.strictObject({
  values: z.record(z.string(), z.unknown()),
});
export type SettingsUpdate = { values: SettingsLayer };

export interface Preset {
  id: string;
  name: string;
  settings: SettingsLayer;
  /** Stored keys that no longer parse; they are left out until the preset is saved again. */
  ignored: SettingsProblem[];
  /** Batches launched with this preset. A used preset cannot be deleted. */
  batchCount: number;
  createdAt: string;
  updatedAt: string;
}

export const PRESET_NAME_MAX = 60;

/** `POST /api/presets` and `PUT /api/presets/:id`. */
export const presetRequestSchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1, 'give the preset a name')
    .max(PRESET_NAME_MAX, `keep the name under ${PRESET_NAME_MAX} characters`),
  settings: z.record(z.string(), z.unknown()),
});
export type PresetRequest = { name: string; settings: SettingsLayer };

/** The body of a refused settings or preset change. */
export interface SettingsErrorBody {
  error: string;
  problems: SettingsProblem[];
}
