// Prompt versions, preambles, composition flags, the lock file and the prompt API shapes (// ADR 0003).
import { z } from 'zod';

export const TIERS = ['static', 'animated', 'interactive', 'media'] as const;
export type Tier = (typeof TIERS)[number];

export const MODES = ['agentic', 'one-shot'] as const;
export type Mode = (typeof MODES)[number];

/** `preambles/` sits next to the prompt folders, so no prompt may take its name. */
export const PREAMBLES_DIR = 'preambles';

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const slugSchema = z
  .string()
  .regex(SLUG, 'use lowercase letters, digits and single hyphens, e.g. tulip-bloom')
  .refine((s) => s !== PREAMBLES_DIR, `"${PREAMBLES_DIR}" is reserved for the preamble folder`);

export const versionSchema = z.int().min(1);

/** The check ids a prompt can name. */
export const CHECK_IDS = [
  'single-file',
  'size',
  'no-network',
  'no-navigation',
  'no-errors',
  'renders',
  'animates',
  'fps',
  'glyph-medium',
  'colour',
  'responsive',
  'interaction',
  'media-input',
  'memory',
] as const;
export type CheckId = (typeof CHECK_IDS)[number];

/** `required`: the check fails the output for this prompt. `n/a`: the check is skipped. */
export const CHECK_EXPECTATIONS = ['required', 'n/a'] as const;
export type CheckExpectation = (typeof CHECK_EXPECTATIONS)[number];

// Keys are limited to the known ids: a misspelt check in a released file could never be fixed.
export const promptChecksSchema = z.partialRecord(z.enum(CHECK_IDS), z.enum(CHECK_EXPECTATIONS));
export type PromptChecks = z.infer<typeof promptChecksSchema>;

/** Front matter of `prompts/<slug>/v<N>.md`. Strict, so a typo in a key fails instead of vanishing. */
export const promptFrontMatterSchema = z
  .strictObject({
    slug: slugSchema,
    version: versionSchema,
    tier: z.enum(TIERS),
    title: z.string().trim().min(1),
    preamble: versionSchema,
    // Loop length for animated pieces. Null for pieces without a loop, so leaving it out is a visible choice.
    duration_s: z.number().positive().nullable(),
    size_limit_kb: z.int().positive(),
    viewports: z
      .array(z.string().regex(/^\d+x\d+$/, 'write a viewport as <width>x<height>, e.g. 1280x720'))
      .min(1),
    checks: promptChecksSchema,
  })
  .refine((fm) => fm.tier !== 'animated' || fm.duration_s !== null, {
    message: 'an animated prompt needs duration_s, the loop length in seconds',
    path: ['duration_s'],
  });
export type PromptFrontMatter = z.infer<typeof promptFrontMatterSchema>;

/** What `params_json` holds: the front matter fields that describe the piece, not its identity. */
export interface PromptParams {
  duration_s: number | null;
  size_limit_kb: number;
  viewports: string[];
}

const choiceSchema = z.strictObject({ allowed: z.string().min(1), forbidden: z.string().min(1) });

/**
 * Front matter of `prompts/preambles/v<N>.md`. The rules and mode blocks live in the body. `solid_backing` came with
 * preamble v2 (ADR 0025): a preamble that has it puts the chosen sentence where its rules block says
 * `{{solid-backing}}`; a preamble without it (v1) composes as it always did.
 */
export const preambleFrontMatterSchema = z.strictObject({
  version: versionSchema,
  web: choiceSchema,
  subagents: choiceSchema,
  solid_backing: choiceSchema.optional(),
});
export type PreambleFrontMatter = z.infer<typeof preambleFrontMatterSchema>;

/** Where a preamble with a `solid_backing` pair puts the chosen sentence: once, in its rules block. */
export const SOLID_BACKING_SLOT = '{{solid-backing}}';

/** The body blocks a preamble must have, marked with `<!-- block: <name> -->` lines. */
export const PREAMBLE_BLOCKS = ['rules', 'agentic', 'one-shot'] as const;
export type PreambleBlock = (typeof PREAMBLE_BLOCKS)[number];

export interface ComposeFlags {
  mode: Mode;
  webAllowed: boolean;
  subagentsAllowed: boolean;
  /**
   * Whether the run allows solid colour under the glyphs. Only a preamble with a `solid_backing` pair
   * reads it; for one without (v1) the text is the same either way, and the composed prompt records null. Left
   * out means forbidden, the default.
   */
  solidBackingAllowed?: boolean;
}

/**
 * Every combination a run can have with a preamble that has no `solid_backing` pair (ADR 0003). One-shot mode
 * uses no tools, so it has one combination, with web search and subagents off. The keys are the keys of
 * `composed` in `prompts/lock.json`.
 */
export const COMPOSE_COMBINATIONS = {
  'agentic/web-on/subagents-on': { mode: 'agentic', webAllowed: true, subagentsAllowed: true },
  'agentic/web-on/subagents-off': { mode: 'agentic', webAllowed: true, subagentsAllowed: false },
  'agentic/web-off/subagents-on': { mode: 'agentic', webAllowed: false, subagentsAllowed: true },
  'agentic/web-off/subagents-off': { mode: 'agentic', webAllowed: false, subagentsAllowed: false },
  'one-shot': { mode: 'one-shot', webAllowed: false, subagentsAllowed: false },
} as const satisfies Record<string, ComposeFlags>;
export type ComposeCombination = keyof typeof COMPOSE_COMBINATIONS;

/**
 * Every combination with a preamble that has a `solid_backing` pair (ADR 0025): each of the combinations
 * above twice, with the backing allowed and forbidden. Solid backing is about the piece, not about tools, so
 * one-shot mode has both.
 */
export const SOLID_BACKING_COMBINATIONS = Object.fromEntries(
  Object.entries(COMPOSE_COMBINATIONS).flatMap(([key, flags]) => [
    [`${key}/solid-backing-on`, { ...flags, solidBackingAllowed: true }],
    [`${key}/solid-backing-off`, { ...flags, solidBackingAllowed: false }],
  ]),
) as Record<SolidBackingCombination, ComposeFlags>;
export type SolidBackingCombination = `${ComposeCombination}/solid-backing-${'on' | 'off'}`;

/** The combinations whose hashes a lock entry holds, by whether its preamble has the `solid_backing` pair. */
export function composeCombinations(solidBacking: boolean): Record<string, ComposeFlags> {
  return solidBacking ? SOLID_BACKING_COMBINATIONS : COMPOSE_COMBINATIONS;
}

// --- prompts/lock.json: the format of ADR 0003, plus `releasedAt` (ADR 0004) ---

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, 'a SHA-256 is 64 lowercase hex characters');

export const preambleLockEntrySchema = z.strictObject({
  sha256: sha256Schema,
  releasedAt: z.iso.datetime(),
});
export type PreambleLockEntry = z.infer<typeof preambleLockEntrySchema>;

const plainComposedSchema = z.strictObject({
  'agentic/web-on/subagents-on': sha256Schema,
  'agentic/web-on/subagents-off': sha256Schema,
  'agentic/web-off/subagents-on': sha256Schema,
  'agentic/web-off/subagents-off': sha256Schema,
  'one-shot': sha256Schema,
}) satisfies z.ZodType<Record<ComposeCombination, string>>;

const solidBackingComposedSchema = z.strictObject({
  'agentic/web-on/subagents-on/solid-backing-on': sha256Schema,
  'agentic/web-on/subagents-on/solid-backing-off': sha256Schema,
  'agentic/web-on/subagents-off/solid-backing-on': sha256Schema,
  'agentic/web-on/subagents-off/solid-backing-off': sha256Schema,
  'agentic/web-off/subagents-on/solid-backing-on': sha256Schema,
  'agentic/web-off/subagents-on/solid-backing-off': sha256Schema,
  'agentic/web-off/subagents-off/solid-backing-on': sha256Schema,
  'agentic/web-off/subagents-off/solid-backing-off': sha256Schema,
  'one-shot/solid-backing-on': sha256Schema,
  'one-shot/solid-backing-off': sha256Schema,
}) satisfies z.ZodType<Record<SolidBackingCombination, string>>;

/** The `composed` field of a lock entry: the five plain keys or the ten solid-backing keys. */
export type ComposedHashes = Partial<Record<ComposeCombination | SolidBackingCombination, string>>;

// One key set or the other, never a mix: which one an entry must have follows from its preamble (verifyLock).
const composedSchema: z.ZodType<ComposedHashes> = z.union([
  plainComposedSchema,
  solidBackingComposedSchema,
]);

export const promptLockEntrySchema = z.strictObject({
  sha256: sha256Schema,
  releasedAt: z.iso.datetime(),
  preamble: versionSchema,
  composed: composedSchema,
});
export type PromptLockEntry = z.infer<typeof promptLockEntrySchema>;

const PREAMBLE_LOCK_KEY = /^v([1-9]\d*)$/;
const PROMPT_LOCK_KEY = /^([a-z0-9]+(?:-[a-z0-9]+)*)@v([1-9]\d*)$/;

export const lockFileSchema = z.strictObject({
  format: z.literal(1),
  preambles: z.record(
    z.string().regex(PREAMBLE_LOCK_KEY, 'preamble keys look like v<N>'),
    preambleLockEntrySchema,
  ),
  prompts: z.record(
    z.string().regex(PROMPT_LOCK_KEY, 'prompt keys look like <slug>@v<N>'),
    promptLockEntrySchema,
  ),
});
export type LockFile = z.infer<typeof lockFileSchema>;

export function emptyLock(): LockFile {
  return { format: 1, preambles: {}, prompts: {} };
}

/** Path of a version file below `prompts/`: `tulip-bloom/v1.md`, or `preambles/v1.md` for a preamble. */
export function versionPath(folder: string, version: number): string {
  return `${folder}/v${version}.md`;
}

/** Key of a preamble version in `lock.json`: `v1`. */
export function preambleLockKey(version: number): string {
  return `v${version}`;
}

export function parsePreambleLockKey(key: string): number | undefined {
  const match = PREAMBLE_LOCK_KEY.exec(key);
  return match ? Number(match[1]) : undefined;
}

/** `tulip-bloom@v1`: the name in the UI, the docs and error messages, and the prompt key in `lock.json`. */
export function versionLabel(slug: string, version: number): string {
  return `${slug}@v${version}`;
}

export function parseVersionLabel(label: string): { slug: string; version: number } | undefined {
  const match = PROMPT_LOCK_KEY.exec(label);
  return match ? { slug: match[1] ?? '', version: Number(match[2]) } : undefined;
}

// --- API ---

export const PROMPTS_PATH = '/api/prompts';

export interface PromptVersionSummary {
  version: number;
  label: string;
  title: string;
  preambleVersion: number;
  /** Whether the version's preamble has the solid-backing rule, so the run option changes its text. */
  solidBackingOption: boolean;
  sha256: string;
  releasedAt: string;
}

export interface PromptSummary {
  slug: string;
  tier: Tier;
  versions: PromptVersionSummary[];
}

export interface PromptVersionDetail extends PromptVersionSummary {
  slug: string;
  tier: Tier;
  body: string;
  params: PromptParams;
  checks: PromptChecks;
}

export interface ComposedPrompt {
  label: string;
  preambleVersion: number;
  mode: Mode;
  /** The flags as composed: one-shot mode forces both to false whatever was asked. */
  webAllowed: boolean;
  subagentsAllowed: boolean;
  /** Null when the preamble has no solid-backing rule (v1): the text says nothing about it either way. */
  solidBackingAllowed: boolean | null;
  text: string;
  /** SHA-256 of `text` as UTF-8; a run stores it as `composed_sha256`. */
  sha256: string;
}

const booleanParam = z.enum(['true', 'false']).transform((v) => v === 'true');

/**
 * Query of `GET /api/prompts/:slug/versions/:version/composed`. Left-out flags take the settings'
 * defaults: agentic mode, web search allowed in agentic mode, subagents off, solid backing forbidden.
 */
export const composeQuerySchema = z
  .strictObject({
    mode: z.enum(MODES).default('agentic'),
    web: booleanParam.optional(),
    subagents: booleanParam.optional(),
    solidBacking: booleanParam.optional(),
  })
  .transform((q): ComposeFlags => ({
    mode: q.mode,
    webAllowed: q.web ?? q.mode === 'agentic',
    subagentsAllowed: q.subagents ?? false,
    solidBackingAllowed: q.solidBacking ?? false,
  }));
