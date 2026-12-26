// Capabilities and limits from the host's T3 caches (`<T3 home>/caches/<instance>.json`).
// The caches hold account emails, workspace ids and endpoints, so nothing here passes a cache object on: every
// value that leaves this module is copied field by field into a fresh object of a fixed shape (the whitelist
// that capabilities.test.ts asserts). Harness comes from `driver`; family from driver, auth type and endpoint,
// never from the slug alone (AGENTS.md forbidden pattern).
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type {
  AccountLimit,
  AuthKind,
  HostId,
  LimitWindow,
  ModelCapability,
  OptionCapability,
  TargetCapability,
} from '@artscii/shared/launcher';
import type { Family } from '@artscii/shared/runs';
import { accountKey } from './account-key.ts';

const optionSchema = z.looseObject({
  id: z.string(),
  type: z.string(),
  options: z.array(z.looseObject({ id: z.string(), isDefault: z.boolean().optional() })).optional(),
  currentValue: z.unknown().optional(),
});

const cacheSchema = z.looseObject({
  driver: z.string(),
  displayName: z.string().optional(),
  enabled: z.boolean().optional(),
  installed: z.boolean().optional(),
  status: z.string().optional(),
  auth: z
    .looseObject({
      status: z.string().optional(),
      type: z.string().optional(),
      email: z.string().optional(),
      workspaceId: z.string().optional(),
      endpoint: z.string().optional(),
    })
    .optional(),
  models: z
    .array(
      z.looseObject({
        slug: z.string(),
        isCustom: z.boolean().optional(),
        isDefault: z.boolean().optional(),
        capabilities: z
          .looseObject({ optionDescriptors: z.array(optionSchema).optional() })
          .optional(),
      }),
    )
    .optional(),
  usageLimits: z
    .looseObject({
      checkedAt: z.string().optional(),
      windows: z
        .array(
          z.looseObject({
            id: z.string(),
            usedPercent: z.number(),
            resetsAt: z.string().optional(),
            windowDurationMins: z.number().optional(),
          }),
        )
        .optional(),
      unavailable: z.looseObject({ reason: z.string().optional() }).optional(),
    })
    .optional(),
});
type Cache = z.infer<typeof cacheSchema>;

export const CUSTOM_ENDPOINT_AUTH = 'customEndpoint';

/** The fields of a `TargetCapability` and its parts; the only ones that leave the runner. */
export const CAPABILITY_FIELDS = [
  'hostId',
  'providerInstanceId',
  'harness',
  'authKind',
  'accountKey',
  'label',
  'models',
  'refusedModels',
  'options',
] as const;
export const MODEL_FIELDS = ['slug', 'family', 'isDefault'] as const;
export const REFUSED_FIELDS = ['slug', 'reason'] as const;
export const OPTION_FIELDS = ['id', 'values', 'default'] as const;
export const LIMIT_FIELDS = [
  'hostId',
  'accountKey',
  'providerInstanceIds',
  'checkedAt',
  'fiveHour',
  'week',
  'unavailable',
] as const;

export interface CacheInstance {
  instanceId: string;
  cache: Cache;
}

/** Reads every `<instance>.json` in `<t3Home>/caches`. An unreadable file is skipped and named in `skipped`. */
export function readCaches(t3Home: string): { instances: CacheInstance[]; skipped: string[] } {
  const dir = path.join(t3Home, 'caches');
  const instances: CacheInstance[] = [];
  const skipped: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const instanceId = entry.name.slice(0, -'.json'.length);
    try {
      const parsed = cacheSchema.safeParse(
        JSON.parse(readFileSync(path.join(dir, entry.name), 'utf8')),
      );
      if (parsed.success) instances.push({ instanceId, cache: parsed.data });
      else skipped.push(instanceId);
    } catch {
      skipped.push(instanceId);
    }
  }
  instances.sort((a, b) => a.instanceId.localeCompare(b.instanceId));
  return { instances, skipped };
}

function usable(cache: Cache): boolean {
  return (
    cache.enabled !== false && cache.installed !== false && (cache.status ?? 'ready') === 'ready'
  );
}

function authKindOf(cache: Cache): AuthKind {
  const type = cache.auth?.type;
  if (type === CUSTOM_ENDPOINT_AUTH) return 'custom-endpoint';
  if (type && cache.auth?.status !== 'unauthenticated') return 'subscription';
  return 'none';
}

/** Antigravity serves several families; there the slug is the only signal. */
export function familyOfSlug(slug: string): Family | null {
  if (slug.startsWith('gemini-')) return 'gemini';
  if (slug.startsWith('claude-')) return 'claude';
  // `gpt-oss-` first: it also starts with `gpt-`.
  if (slug.startsWith('gpt-oss-')) return 'gpt-oss';
  if (slug.startsWith('gpt-')) return 'gpt';
  if (slug.startsWith('deepseek-')) return 'deepseek';
  return null;
}

/** The family behind a custom endpoint: its host name first, then the custom slug. Never "claude". */
function endpointFamily(endpoint: string | undefined, slug: string): Family {
  let hostName: string;
  try {
    hostName = endpoint ? new URL(endpoint).hostname.toLowerCase() : '';
  } catch {
    hostName = '';
  }
  if (hostName.includes('deepseek')) return 'deepseek';
  const bySlug = familyOfSlug(slug);
  return bySlug && bySlug !== 'claude' ? bySlug : 'other';
}

type Model = NonNullable<Cache['models']>[number];

/** Decides each model: a target with its family, or refused with the reason. */
function classify(
  cache: Cache,
  kind: AuthKind,
  model: Model,
): { family: Family } | { reason: string } {
  if (cache.driver === 'claudeAgent') {
    if (kind === 'custom-endpoint') {
      // A custom endpoint echoes Claude names back (AGENTS.md), so a `claude-` slug is refused there even when
      // it was added as a custom model: it would claim a family the endpoint does not prove.
      if (!model.isCustom || model.slug.startsWith('claude-')) {
        return { reason: 'a Claude slug on a custom endpoint; the endpoint does not serve Claude' };
      }
      return { family: endpointFamily(cache.auth?.endpoint, model.slug) };
    }
    if (kind === 'none') return { reason: 'the instance is not signed in' };
    if (!model.slug.startsWith('claude-')) {
      return { reason: 'not a Claude slug on a Claude subscription' };
    }
    return { family: 'claude' };
  }
  if (cache.driver === 'antigravity') {
    if (kind === 'none') return { reason: 'the instance is not signed in' };
    const family = familyOfSlug(model.slug);
    return family ? { family } : { reason: 'no known model family for this slug' };
  }
  if (cache.driver === 'codex') {
    // Codex can point at another provider's base URL; then the slug proves nothing, as with Claude above.
    if (kind === 'custom-endpoint') {
      return { reason: 'a custom endpoint on Codex; the endpoint does not prove the model family' };
    }
    if (kind === 'none') return { reason: 'the instance is not signed in' };
    if (familyOfSlug(model.slug) !== 'gpt') {
      return { reason: 'not a GPT slug on an OpenAI sign-in' };
    }
    return { family: 'gpt' };
  }
  return { reason: `driver ${cache.driver} is not supported by ArtSCII yet` };
}

/** One entry per option id across the instance's models, values in first-seen order. */
function optionsOf(models: Model[]): OptionCapability[] {
  const byId = new Map<string, { values: string[]; default: string | null }>();
  const defaultModel = models.find((m) => m.isDefault) ?? models[0];
  for (const model of models) {
    for (const d of model.capabilities?.optionDescriptors ?? []) {
      const values =
        d.type === 'boolean' ? ['true', 'false'] : (d.options ?? []).map((o) => String(o.id));
      let entry = byId.get(d.id);
      if (!entry) {
        entry = { values: [], default: null };
        byId.set(d.id, entry);
      }
      for (const v of values) if (!entry.values.includes(v)) entry.values.push(v);
      if (model === defaultModel) {
        const def =
          d.type === 'boolean'
            ? typeof d.currentValue === 'boolean'
              ? String(d.currentValue)
              : null
            : ((d.options ?? []).find((o) => o.isDefault)?.id ?? null);
        entry.default = def === null ? null : String(def);
      }
    }
  }
  return [...byId].map(([id, e]) => ({
    id: String(id),
    values: [...e.values],
    default: e.default,
  }));
}

export function capabilitiesFromCaches(
  hostId: HostId,
  instances: CacheInstance[],
): TargetCapability[] {
  const out: TargetCapability[] = [];
  for (const { instanceId, cache } of instances) {
    if (!usable(cache)) continue;
    const kind = authKindOf(cache);
    const models: ModelCapability[] = [];
    const refused: { slug: string; reason: string }[] = [];
    for (const model of cache.models ?? []) {
      const verdict = classify(cache, kind, model);
      if ('family' in verdict) {
        models.push({
          slug: String(model.slug),
          family: verdict.family,
          isDefault: model.isDefault === true,
        });
      } else {
        refused.push({ slug: String(model.slug), reason: verdict.reason });
      }
    }
    // The default may be a refused Claude slug on a custom endpoint; then the first target is the default.
    if (models.length > 0 && !models.some((m) => m.isDefault)) models[0]!.isDefault = true;
    const key =
      kind === 'none'
        ? null
        : accountKey(cache.driver, cache.auth ?? {}, { hostId, instanceId }).key;
    out.push({
      hostId,
      providerInstanceId: instanceId,
      harness: String(cache.driver),
      authKind: kind,
      accountKey: key,
      label: String(cache.displayName ?? instanceId),
      models,
      refusedModels: refused,
      options: optionsOf(
        (cache.models ?? []).filter((m) => !('reason' in classify(cache, kind, m))),
      ),
    });
  }
  return out;
}

/**
 * The window by its Claude id, else the one window of that length: Codex names its windows `primary` and
 * `secondary`. Antigravity reports two windows per length (Gemini and third-party models), which this does not
 * guess between, so it still has none.
 */
function windowOf(cache: Cache, id: string, minutes: number): LimitWindow | null {
  const windows = cache.usageLimits?.windows ?? [];
  const sameLength = windows.filter((x) => x.windowDurationMins === minutes);
  const w =
    windows.find((x) => x.id === id) ?? (sameLength.length === 1 ? sameLength[0] : undefined);
  return w
    ? { usedPercent: Number(w.usedPercent), resetsAt: w.resetsAt ? String(w.resetsAt) : null }
    : null;
}

export function limitsFromCaches(hostId: HostId, instances: CacheInstance[]): AccountLimit[] {
  const byKey = new Map<string, AccountLimit>();
  for (const { instanceId, cache } of instances) {
    if (!usable(cache) || authKindOf(cache) === 'none') continue;
    const key = accountKey(cache.driver, cache.auth ?? {}, { hostId, instanceId }).key;
    const existing = byKey.get(key);
    if (existing) {
      existing.providerInstanceIds.push(instanceId);
      continue;
    }
    const ul = cache.usageLimits;
    const fiveHour = windowOf(cache, 'five_hour', 5 * 60);
    const week = windowOf(cache, 'seven_day', 7 * 24 * 60);
    const unavailable = !ul
      ? 'no usageLimits in the cache'
      : ul.unavailable
        ? String(ul.unavailable.reason ?? 'unavailable')
        : !fiveHour && !week
          ? 'no usage windows in the cache'
          : null;
    byKey.set(key, {
      hostId,
      accountKey: key,
      providerInstanceIds: [instanceId],
      checkedAt: ul?.checkedAt ? String(ul.checkedAt) : null,
      fiveHour,
      week,
      unavailable,
    });
  }
  return [...byKey.values()];
}
