import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { accountKey } from './account-key.ts';
import {
  CAPABILITY_FIELDS,
  LIMIT_FIELDS,
  MODEL_FIELDS,
  OPTION_FIELDS,
  REFUSED_FIELDS,
  capabilitiesFromCaches,
  limitsFromCaches,
  readCaches,
} from './capabilities.ts';

// Synthetic caches in the shape of the real ones (field names checked 2026-11-27). Every identity
// value is made up; the test fails if one of them leaves the module.
const SECRETS = [
  'someone@example.test',
  'ws-11111111-2222',
  'https://api.deepseek.example/anthropic',
  'grp-9999',
  'gpt-user@example.test',
  'ws-codex-3333',
];

const effort = (def: string) => ({
  id: 'effort',
  type: 'select',
  options: ['low', 'medium', 'high'].map((id) =>
    id === def ? { id, label: id, isDefault: true } : { id, label: id },
  ),
});

const claude = (email: string, overrides: object = {}) => ({
  displayName: 'Claude-3',
  driver: 'claudeAgent',
  enabled: true,
  installed: true,
  status: 'ready',
  auth: {
    status: 'authenticated',
    email,
    workspaceId: 'ws-11111111-2222',
    type: 'Claude Pro',
    label: 'Claude Pro Subscription',
  },
  continuation: { groupKey: 'grp-9999' },
  models: [
    {
      slug: 'claude-opus-5-5',
      isCustom: false,
      isDefault: true,
      capabilities: { optionDescriptors: [effort('medium'), { id: 'fastMode', type: 'boolean' }] },
    },
    {
      slug: 'claude-haiku-5-5',
      isCustom: false,
      capabilities: { optionDescriptors: [effort('low')] },
    },
  ],
  usageLimits: {
    checkedAt: '2026-11-27T09:00:00.000Z',
    windows: [
      { id: 'five_hour', kind: 'session', usedPercent: 12 },
      { id: 'seven_day', kind: 'weekly', usedPercent: 40, resetsAt: '2026-12-03T04:00:00.000Z' },
    ],
  },
  ...overrides,
});

const CACHES: Record<string, object> = {
  claudeAgent_claude_3: claude('someone@example.test'),
  // The same account under another instance id.
  claudeAgent_alias: claude('SOMEONE@example.test', { displayName: 'Alias' }),
  claudeAgent_deepseek: {
    displayName: 'Deepseek',
    driver: 'claudeAgent',
    enabled: true,
    installed: true,
    status: 'ready',
    auth: {
      status: 'authenticated',
      type: 'customEndpoint',
      label: 'Custom API endpoint',
      endpoint: 'https://api.deepseek.example/anthropic',
    },
    models: [
      {
        slug: 'claude-opus-5-5',
        isCustom: false,
        isDefault: true,
        capabilities: { optionDescriptors: [effort('medium')] },
      },
      { slug: 'deepseek-flash', isCustom: true, capabilities: { optionDescriptors: [] } },
      { slug: 'claude-sonnet-5-5', isCustom: true, capabilities: { optionDescriptors: [] } },
    ],
    usageLimits: {
      checkedAt: '2026-11-27T09:00:00.000Z',
      windows: [],
      unavailable: { reason: 'unsupported' },
    },
  },
  antigravity: {
    displayName: 'Antigravity',
    driver: 'antigravity',
    enabled: true,
    installed: true,
    status: 'ready',
    auth: { status: 'authenticated', type: 'oauth-personal', label: 'Google account' },
    models: [
      {
        slug: 'gemini-4-neon',
        isDefault: true,
        capabilities: {
          optionDescriptors: [
            { id: 'thought_level', type: 'select', options: [{ id: 'low' }, { id: 'high' }] },
          ],
        },
      },
      { slug: 'claude-opus-5-5', capabilities: { optionDescriptors: [] } },
      { slug: 'gpt-oss-120b-medium', capabilities: { optionDescriptors: [] } },
      { slug: 'mystery-1', capabilities: { optionDescriptors: [] } },
    ],
  },
  codex_off: {
    displayName: 'Codex',
    driver: 'codex',
    enabled: false,
    installed: false,
    status: 'disabled',
    auth: { status: 'unknown' },
  },
  // The shape of T3's Codex cache (checked on studio, 2026-12-18): windows named primary and secondary.
  codex: {
    displayName: 'Codex',
    driver: 'codex',
    enabled: true,
    installed: true,
    status: 'ready',
    auth: {
      status: 'authenticated',
      type: 'chatgpt',
      label: 'ChatGPT Plus Subscription',
      email: 'gpt-user@example.test',
      workspaceId: 'ws-codex-3333',
    },
    models: [
      {
        slug: 'gpt-6.3-astra',
        isCustom: false,
        isDefault: true,
        capabilities: {
          optionDescriptors: [
            {
              id: 'reasoningEffort',
              type: 'select',
              options: [{ id: 'low', isDefault: true }, { id: 'medium' }, { id: 'high' }],
            },
            {
              id: 'serviceTier',
              type: 'select',
              options: [{ id: 'default', isDefault: true }, { id: 'priority' }],
            },
          ],
        },
      },
      { slug: 'gpt-oss-20b', isCustom: true, capabilities: { optionDescriptors: [] } },
    ],
    usageLimits: {
      checkedAt: '2026-12-18T18:20:22.218Z',
      windows: [
        { id: 'primary', kind: 'session', usedPercent: 0, windowDurationMins: 300 },
        {
          id: 'secondary',
          kind: 'weekly',
          usedPercent: 13,
          windowDurationMins: 10080,
          resetsAt: '2026-12-22T19:58:25.000Z',
        },
      ],
    },
  },
  // Two windows of each length (Gemini and third-party models): no guess between them.
  antigravity_windows: {
    displayName: 'Antigravity 2',
    driver: 'antigravity',
    enabled: true,
    installed: true,
    status: 'ready',
    auth: { status: 'authenticated', type: 'oauth-personal' },
    models: [{ slug: 'gemini-4-neon', capabilities: { optionDescriptors: [] } }],
    usageLimits: {
      checkedAt: '2026-12-18T18:20:22.218Z',
      windows: [
        { id: 'gemini-5h', usedPercent: 9, windowDurationMins: 300 },
        { id: '3p-5h', usedPercent: 1, windowDurationMins: 300 },
      ],
    },
  },
};

describe('capabilities from the T3 caches', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(os.tmpdir(), 'artscii-caches-'));
    mkdirSync(path.join(home, 'caches', 'acp-registry'), { recursive: true });
    for (const [id, cache] of Object.entries(CACHES)) {
      writeFileSync(path.join(home, 'caches', `${id}.json`), JSON.stringify(cache));
    }
    writeFileSync(path.join(home, 'caches', 'broken.json'), '{not json');
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const caps = () => capabilitiesFromCaches('notebook', readCaches(home).instances);
  const byId = (id: string) => caps().find((c) => c.providerInstanceId === id)!;

  it('lets only the whitelisted fields out, and none of the identity values', () => {
    const { skipped } = readCaches(home);
    expect(skipped).toEqual(['broken']);
    const all = caps();
    const limits = limitsFromCaches('notebook', readCaches(home).instances);
    for (const cap of all) {
      expect(Object.keys(cap).sort()).toEqual([...CAPABILITY_FIELDS].sort());
      for (const m of cap.models) expect(Object.keys(m).sort()).toEqual([...MODEL_FIELDS].sort());
      for (const r of cap.refusedModels)
        expect(Object.keys(r).sort()).toEqual([...REFUSED_FIELDS].sort());
      for (const o of cap.options) expect(Object.keys(o).sort()).toEqual([...OPTION_FIELDS].sort());
    }
    for (const l of limits) expect(Object.keys(l).sort()).toEqual([...LIMIT_FIELDS].sort());
    const text = JSON.stringify([all, limits]).toLowerCase();
    for (const secret of SECRETS) expect(text).not.toContain(secret.toLowerCase());
    expect(text).not.toContain('deepseek.example');
  });

  it('skips disabled instances', () => {
    expect(caps().map((c) => c.providerInstanceId)).not.toContain('codex_off');
  });

  it('Codex: GPT slugs are family gpt, other slugs refused, only reasoningEffort-like options kept', () => {
    const codex = byId('codex');
    expect(codex).toMatchObject({ harness: 'codex', authKind: 'subscription' });
    expect(codex.models).toEqual([{ slug: 'gpt-6.3-astra', family: 'gpt', isDefault: true }]);
    expect(codex.refusedModels).toEqual([
      { slug: 'gpt-oss-20b', reason: expect.stringMatching(/not a GPT slug/) },
    ]);
    // serviceTier stays in the capability (it is the cache's truth); effortOptions leaves it out of the efforts.
    expect(codex.options.map((o) => o.id)).toEqual(['reasoningEffort', 'serviceTier']);
    expect(codex.options[0]).toEqual({
      id: 'reasoningEffort',
      values: ['low', 'medium', 'high'],
      default: 'low',
    });
  });

  it('Codex on a custom endpoint or signed out: every model refused', () => {
    const base = CACHES['codex'] as { auth: object };
    const variants = [
      { auth: { status: 'authenticated', type: 'customEndpoint', endpoint: 'https://x.example' } },
      { auth: { status: 'unauthenticated' } },
    ];
    for (const v of variants) {
      const [cap] = capabilitiesFromCaches('notebook', [
        { instanceId: 'codex', cache: { ...base, ...v, driver: 'codex' } },
      ]);
      expect(cap!.models).toEqual([]);
      expect(cap!.refusedModels).toHaveLength(2);
    }
  });

  it('a Claude subscription: harness from driver, family claude, options merged per id', () => {
    const accountTwo = byId('claudeAgent_claude_3');
    expect(accountTwo).toMatchObject({
      harness: 'claudeAgent',
      authKind: 'subscription',
      label: 'Claude-3',
      refusedModels: [],
    });
    expect(accountTwo.models).toEqual([
      { slug: 'claude-opus-5-5', family: 'claude', isDefault: true },
      { slug: 'claude-haiku-5-5', family: 'claude', isDefault: false },
    ]);
    expect(accountTwo.options).toEqual([
      { id: 'effort', values: ['low', 'medium', 'high'], default: 'medium' },
      { id: 'fastMode', values: ['true', 'false'], default: null },
    ]);
  });

  it('a custom endpoint: only its custom slugs become targets, Claude slugs are refused', () => {
    const ds = byId('claudeAgent_deepseek');
    expect(ds.authKind).toBe('custom-endpoint');
    expect(ds.models).toEqual([{ slug: 'deepseek-flash', family: 'deepseek', isDefault: true }]);
    expect(ds.refusedModels).toEqual([
      { slug: 'claude-opus-5-5', reason: expect.stringMatching(/custom endpoint/) },
      { slug: 'claude-sonnet-5-5', reason: expect.stringMatching(/custom endpoint/) },
    ]);
    expect(ds.options).toEqual([]);
  });

  it('Antigravity: family per slug, Claude through Antigravity has harness antigravity', () => {
    const ag = byId('antigravity');
    expect(ag.harness).toBe('antigravity');
    expect(ag.models.map((m) => [m.slug, m.family])).toEqual([
      ['gemini-4-neon', 'gemini'],
      ['claude-opus-5-5', 'claude'],
      ['gpt-oss-120b-medium', 'gpt-oss'],
    ]);
    expect(ag.refusedModels.map((r) => r.slug)).toEqual(['mystery-1']);
  });

  it('the same account gives the same key on every instance and host; no identity is scoped per host', () => {
    expect(byId('claudeAgent_alias').accountKey).toBe(byId('claudeAgent_claude_3').accountKey);
    const elsewhere = capabilitiesFromCaches('studio', readCaches(home).instances);
    const elsewhereKey = (id: string) =>
      elsewhere.find((c) => c.providerInstanceId === id)!.accountKey;
    expect(elsewhereKey('claudeAgent_claude_3')).toBe(byId('claudeAgent_claude_3').accountKey);
    expect(elsewhereKey('antigravity')).not.toBe(byId('antigravity').accountKey);
    expect(byId('claudeAgent_claude_3').accountKey).toMatch(/^[0-9a-f]{64}$/);
    expect(
      accountKey('antigravity', { type: 'oauth-personal' }, { hostId: 'a', instanceId: 'b' }).basis,
    ).toBe('instance');
  });

  it('limits: one row per account with both windows, or why there are none', () => {
    const limits = limitsFromCaches('notebook', readCaches(home).instances);
    const claudeRow = limits.find((l) => l.providerInstanceIds.includes('claudeAgent_claude_3'))!;
    expect(claudeRow.providerInstanceIds.sort()).toEqual([
      'claudeAgent_alias',
      'claudeAgent_claude_3',
    ]);
    expect(claudeRow).toMatchObject({
      fiveHour: { usedPercent: 12, resetsAt: null },
      week: { usedPercent: 40, resetsAt: '2026-12-03T04:00:00.000Z' },
      unavailable: null,
    });
    expect(
      limits.find((l) => l.providerInstanceIds.includes('claudeAgent_deepseek'))!.unavailable,
    ).toBe('unsupported');
    expect(limits.find((l) => l.providerInstanceIds.includes('antigravity'))!.unavailable).toBe(
      'no usageLimits in the cache',
    );
    expect(limits.find((l) => l.providerInstanceIds.includes('codex'))).toMatchObject({
      fiveHour: { usedPercent: 0, resetsAt: null },
      week: { usedPercent: 13, resetsAt: '2026-12-22T19:58:25.000Z' },
      unavailable: null,
    });
    expect(limits.find((l) => l.providerInstanceIds.includes('antigravity_windows'))).toMatchObject(
      { fiveHour: null, week: null, unavailable: 'no usage windows in the cache' },
    );
  });
});
