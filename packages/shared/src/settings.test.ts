import { describe, expect, it } from 'vitest';
import {
  SETTING_DEFINITIONS,
  SETTING_KEYS,
  checkResolved,
  defaultSettings,
  keysForScope,
  parseLayer,
  resolveSettings,
  type Settings,
} from './settings.ts';

describe('setting definitions', () => {
  it('gives every setting a default that its own schema accepts', () => {
    for (const key of SETTING_KEYS) {
      const definition = SETTING_DEFINITIONS[key];
      expect(definition.schema.safeParse(definition.default).success, key).toBe(true);
      expect(definition.scopes, key).toContain('global');
    }
  });

  it('has defaults that pass the cross-field checks, so a fresh database works', () => {
    expect(checkResolved(defaultSettings())).toEqual([]);
  });

  it('keeps the documented defaults', () => {
    const d = defaultSettings();
    expect(d['run.mode']).toBe('agentic');
    expect(d['run.webSearch']).toBe(true);
    expect(d['run.subagents']).toBe(false);
    expect(d['run.repeats']).toBe(3);
    expect(d['judge.sameFamily']).toBe('include-flagged');
    expect(d['headline.source']).toBe('human-then-ai');
    expect(d['limits.noNew5hPct']).toBe(60);
    expect(d['limits.noNewWeekPct']).toBe(90);
    expect(d['judge.panel'].map((m) => m.accounts)).toEqual([
      ['Claude 1', 'Claude 2'],
      ['Antigravity'],
    ]);
    expect(d['judge.holdout']).toMatchObject({ kind: 'model', model: 'claude-sonnet-5-5' });
    expect(d['judge.reservedAccounts']).toEqual([]);
  });

  it('hands out a fresh copy of the defaults each time', () => {
    const first = defaultSettings();
    first['judge.panel'].pop();
    expect(defaultSettings()['judge.panel']).toHaveLength(2);
  });

  it('lets presets and batches set only the keys of their scope', () => {
    expect(keysForScope('batch')).toEqual([
      'run.mode',
      'run.webSearch',
      'run.subagents',
      'run.solidBacking',
      'run.repeats',
      'run.effort',
      'host.runs',
      'host.judges',
    ]);
    expect(keysForScope('preset')).toContain('judge.panel');
    expect(keysForScope('preset')).not.toContain('judge.sameFamily');
    expect(keysForScope('global')).toEqual(SETTING_KEYS);
  });
});

describe('resolveSettings', () => {
  it('returns the defaults when no layer sets anything', () => {
    const { settings, sources } = resolveSettings({});
    expect(settings).toEqual(defaultSettings());
    expect(new Set(Object.values(sources))).toEqual(new Set(['default']));
  });

  it('applies defaults ← global ← preset ← batch, the later layer winning', () => {
    const { settings, sources } = resolveSettings({
      global: { 'run.repeats': 5, 'host.runs': 'notebook', 'loop.maxRounds': 4 },
      preset: { 'run.repeats': 1, 'loop.maxRounds': 2 },
      batch: { 'run.repeats': 2 },
    });
    expect(settings['run.repeats']).toBe(2);
    expect(sources['run.repeats']).toBe('batch');
    expect(settings['loop.maxRounds']).toBe(2);
    expect(sources['loop.maxRounds']).toBe('preset');
    expect(settings['host.runs']).toBe('notebook');
    expect(sources['host.runs']).toBe('global');
    expect(sources['run.mode']).toBe('default');
  });

  it('skips a key that a layer may not set, so a stale row cannot widen its scope', () => {
    const layers = {
      preset: { 'judge.sameFamily': 'exclude' },
      batch: { 'judge.panel': [] },
    } as unknown as Parameters<typeof resolveSettings>[0];
    const { settings, sources } = resolveSettings(layers);
    expect(settings['judge.sameFamily']).toBe('include-flagged');
    expect(settings['judge.panel']).toHaveLength(2);
    expect(sources['judge.sameFamily']).toBe('default');
  });

  it('forces web search and subagents off in one-shot mode, from whichever layer', () => {
    const { settings, sources } = resolveSettings({
      global: { 'run.subagents': true },
      batch: { 'run.mode': 'one-shot' },
    });
    expect(settings['run.webSearch']).toBe(false);
    expect(settings['run.subagents']).toBe(false);
    expect(sources['run.webSearch']).toBe('one-shot');
    expect(sources['run.subagents']).toBe('one-shot');
  });

  it('does not share arrays with its input', () => {
    const panel = [
      {
        family: 'claude' as const,
        model: 'claude-opus-5-5',
        level: 'high',
        accounts: ['Claude 2'],
      },
    ];
    const { settings } = resolveSettings({ global: { 'judge.panel': panel } });
    panel[0]!.accounts.push('Claude 1');
    expect(settings['judge.panel'][0]!.accounts).toEqual(['Claude 2']);
  });
});

describe('parseLayer', () => {
  it('accepts valid values and keeps what the schemas produce', () => {
    const result = parseLayer('preset', { 'run.repeats': 1, 'judge.holdout': { kind: 'human' } });
    expect(result).toEqual({
      ok: true,
      layer: { 'run.repeats': 1, 'judge.holdout': { kind: 'human' } },
    });
  });

  it('says what to fix for unknown keys, keys outside the scope and bad values', () => {
    const result = parseLayer('preset', {
      'run.repats': 3,
      'judge.sameFamily': 'exclude',
      'run.repeats': 0,
      'limits.noNew5hPct': 50,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const messages = result.problems.map((p) => p.message);
    expect(messages).toContain(
      'There is no setting "run.repats". Reload the page: the list of settings may have changed.',
    );
    expect(messages).toContain(
      'Same-family judges can only be set in the global settings. Remove it from a preset.',
    );
    expect(messages).toContain('Repeats: use a whole number from 1 to 10.');
    expect(result.problems.find((p) => p.key === 'limits.noNew5hPct')?.message).toContain(
      'the global settings',
    );
  });

  it('names the panel member and field that is wrong', () => {
    const result = parseLayer('global', {
      'judge.panel': [
        { family: 'claude', model: 'claude-opus-5-5', level: 'high', accounts: ['Claude 1'] },
        { family: 'gemini', model: ' ', level: 'high', accounts: [] },
      ],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems[0]!.message).toBe(
      'Judge panel: #2 model: name the model, e.g. claude-opus-5-5; #2 accounts: list at least one account, e.g. Claude 1.',
    );
  });

  it('refuses one-shot mode with web search or subagents on in the same layer', () => {
    const result = parseLayer('batch', { 'run.mode': 'one-shot', 'run.webSearch': true });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems).toEqual([
      {
        key: 'run.webSearch',
        message:
          'Web search is always off in one-shot mode. Turn it off, remove it here, or pick agentic mode.',
      },
    ]);
  });

  it('refuses a body that is not an object', () => {
    expect(parseLayer('global', [1]).ok).toBe(false);
    expect(parseLayer('global', null).ok).toBe(false);
  });
});

describe('checkResolved', () => {
  const withValues = (values: Partial<Settings>): Settings => ({ ...defaultSettings(), ...values });

  it('refuses a NO-NEW threshold above the SAVE threshold', () => {
    const problems = checkResolved(withValues({ 'limits.noNewWeekPct': 99 }));
    expect(problems).toHaveLength(1);
    expect(problems[0]!.key).toBe('limits.noNewWeekPct');
    expect(problems[0]!.message).toContain('weekly NO-NEW threshold (99 %) is above the SAVE');
  });

  it('accepts NO-NEW equal to SAVE, so both can sit at 100 % to switch the gate off', () => {
    expect(
      checkResolved(withValues({ 'limits.noNew5hPct': 90, 'limits.noNewWeekPct': 98 })),
    ).toEqual([]);
    expect(checkResolved(withValues({ 'limits.noNew5hPct': 91 })).map((p) => p.key)).toEqual([
      'limits.noNew5hPct',
    ]);
  });

  it('refuses judges on accounts kept free, a duplicate panel member and a held-out judge on the panel', () => {
    const opus = { family: 'claude' as const, model: 'claude-opus-5-5', level: 'high' };
    const problems = checkResolved(
      withValues({
        'judge.panel': [
          { ...opus, accounts: ['Claude 3'] },
          { ...opus, accounts: ['Claude 1'] },
        ],
        'judge.holdout': { kind: 'model', ...opus, accounts: ['Claude 4'] },
        'judge.reservedAccounts': ['Claude 3', 'Claude 4'],
      }),
    );
    expect(problems.map((p) => p.message)).toEqual([
      'Panel member claude-opus-5-5 (claude) uses Claude 3, which is kept free. Pick another account, or remove Claude 3 from "Accounts kept free".',
      'The panel lists claude-opus-5-5 (claude) twice. Remove one, or pick a different model.',
      expect.stringContaining('The held-out judge claude-opus-5-5 (claude) is also on the panel.'),
      expect.stringContaining('The held-out judge uses Claude 4, which is kept free.'),
    ]);
  });

  it('accepts the human judge as the held-out judge', () => {
    expect(checkResolved(withValues({ 'judge.holdout': { kind: 'human' } }))).toEqual([]);
  });
});
