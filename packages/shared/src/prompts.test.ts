import { describe, expect, it } from 'vitest';
import {
  composeQuerySchema,
  COMPOSE_COMBINATIONS,
  SOLID_BACKING_COMBINATIONS,
  lockFileSchema,
  parseVersionLabel,
  promptFrontMatterSchema,
  slugSchema,
  versionLabel,
  versionPath,
} from '@artscii/shared/prompts';

const valid = {
  slug: 'tulip-bloom',
  version: 1,
  tier: 'animated',
  title: 'Tulip bloom',
  preamble: 1,
  duration_s: 12,
  size_limit_kb: 150,
  viewports: ['1280x720', '1080x1920'],
  checks: { animates: 'required', interaction: 'n/a' },
};

describe('promptFrontMatterSchema', () => {
  it('accepts the documented example', () => {
    expect(promptFrontMatterSchema.parse(valid)).toEqual(valid);
  });

  it('rejects an unknown key, so a typo does not vanish', () => {
    expect(promptFrontMatterSchema.safeParse({ ...valid, size_limt_kb: 1 }).success).toBe(false);
  });

  it('rejects bad values', () => {
    const bad = [
      { tier: 'wobbly' },
      { version: 0 },
      { version: 1.5 },
      { viewports: ['1280*720'] },
      { viewports: [] },
      { checks: { animates: 'maybe' } },
      { checks: { Animates: 'required' } },
      { checks: { animated: 'required' } },
      { slug: 'Tulip Bloom' },
      { slug: 'preambles' },
      { title: ' ' },
    ];
    for (const patch of bad) {
      expect(
        promptFrontMatterSchema.safeParse({ ...valid, ...patch }).success,
        JSON.stringify(patch),
      ).toBe(false);
    }
  });

  it('requires a loop length for animated prompts only', () => {
    expect(promptFrontMatterSchema.safeParse({ ...valid, duration_s: null }).success).toBe(false);
    expect(
      promptFrontMatterSchema.safeParse({ ...valid, tier: 'static', duration_s: null }).success,
    ).toBe(true);
  });
});

describe('composeQuerySchema', () => {
  it('fills in the default settings', () => {
    expect(composeQuerySchema.parse({})).toEqual({
      mode: 'agentic',
      webAllowed: true,
      subagentsAllowed: false,
      solidBackingAllowed: false,
    });
    expect(composeQuerySchema.parse({ mode: 'one-shot' })).toMatchObject({ webAllowed: false });
  });

  it('reads explicit flags and rejects anything else', () => {
    expect(
      composeQuerySchema.parse({ web: 'false', subagents: 'true', solidBacking: 'true' }),
    ).toEqual({
      mode: 'agentic',
      webAllowed: false,
      subagentsAllowed: true,
      solidBackingAllowed: true,
    });
    expect(composeQuerySchema.safeParse({ web: 'yes' }).success).toBe(false);
    expect(composeQuerySchema.safeParse({ extra: '1' }).success).toBe(false);
  });
});

describe('lock helpers', () => {
  it('builds paths, keys and labels', () => {
    expect(versionPath('tulip-bloom', 2)).toBe('tulip-bloom/v2.md');
    expect(versionLabel('tulip-bloom', 2)).toBe('tulip-bloom@v2');
    expect(parseVersionLabel('tulip-bloom@v2')).toEqual({ slug: 'tulip-bloom', version: 2 });
    expect(parseVersionLabel('tulip-bloom@v0')).toBeUndefined();
    expect(slugSchema.safeParse('koi-pond').success).toBe(true);
  });

  it('accepts the ADR 0003 format and rejects a short hash or a wrong key', () => {
    const sha = 'a'.repeat(64);
    const composed = Object.fromEntries(Object.keys(COMPOSE_COMBINATIONS).map((k) => [k, sha]));
    const entry = { sha256: sha, releasedAt: '2026-11-26T12:00:00.000Z', preamble: 1, composed };
    const lock = {
      format: 1,
      preambles: { v1: { sha256: sha, releasedAt: entry.releasedAt } },
      prompts: { 'koi-pond@v1': entry },
    };
    expect(lockFileSchema.safeParse(lock).success).toBe(true);
    const solid = Object.fromEntries(Object.keys(SOLID_BACKING_COMBINATIONS).map((k) => [k, sha]));
    const v2 = { ...lock, prompts: { 'koi-pond@v2': { ...entry, preamble: 2, composed: solid } } };
    expect(lockFileSchema.safeParse(v2).success).toBe(true);
    const bad = [
      { ...lock, prompts: { 'koi-pond@v2': { ...entry, composed: { ...composed, ...solid } } } },
      { ...lock, prompts: { 'koi-pond@v1': { ...entry, sha256: 'abc' } } },
      { ...lock, prompts: { 'koi-pond/v1.md': entry } },
      { ...lock, preambles: { '1': lock.preambles.v1 } },
      { ...lock, extra: true },
    ];
    for (const b of bad) expect(lockFileSchema.safeParse(b).success, JSON.stringify(b)).toBe(false);
  });
});
