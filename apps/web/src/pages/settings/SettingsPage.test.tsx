import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SETTING_KEYS, defaultSettings, settingDefinition } from '@artscii/shared/settings';
import { formatValue, groupProblems, layerKeys, withValue, withoutKey } from './form.ts';
import { GlobalSettingsForm, PresetEditor, SettingsPage } from './SettingsPage.tsx';

const noop = () => undefined;
const hosts = [{ id: 'manual', name: 'manual', kind: 'manual' }];

describe('settings form helpers', () => {
  it('drops a global override that equals the default', () => {
    const d = defaultSettings();
    const layer = withValue({}, 'run.repeats', 1, d['run.repeats']);
    expect(layer).toEqual({ 'run.repeats': 1 });
    expect(withValue(layer, 'run.repeats', 3, d['run.repeats'])).toEqual({});
    // A preset keeps an override even when it equals the global value: it pins the value.
    expect(withValue({}, 'run.repeats', 3)).toEqual({ 'run.repeats': 3 });
    expect(withoutKey({ 'run.repeats': 1 }, 'run.repeats')).toEqual({});
  });

  it('lists a layer in definition order and splits problems by key', () => {
    expect(layerKeys({ 'loop.maxRounds': 2, 'run.mode': 'agentic' })).toEqual([
      'run.mode',
      'loop.maxRounds',
    ]);
    expect(
      groupProblems([
        { key: 'run.repeats', message: 'a' },
        { key: null, message: 'b' },
      ]),
    ).toEqual({ byKey: { 'run.repeats': ['a'] }, general: ['b'] });
  });

  it('writes every default as one readable line', () => {
    const d = defaultSettings();
    expect(formatValue('judge.panel', d['judge.panel'])).toBe(
      'claude-opus-5-5 high on Claude 1 or Claude 2; gemini-4-neon high on Antigravity',
    );
    expect(formatValue('judge.holdout', d['judge.holdout'])).toBe(
      'claude-sonnet-5-5 high on Claude 1',
    );
    expect(formatValue('judge.holdout', { kind: 'human' })).toBe('you (human)');
    expect(formatValue('host.runs', null)).toBe('chosen at each launch');
    expect(formatValue('limits.noNew5hPct', 60)).toBe('60 %');
    expect(formatValue('judge.sameFamily', 'include-flagged')).toBe('Included and flagged');
    for (const key of SETTING_KEYS) expect(formatValue(key, d[key]), key).not.toBe('');
  });
});

describe('settings page', () => {
  it('shows a loading state before the data arrives', () => {
    expect(renderToStaticMarkup(<SettingsPage />)).toContain('Loading the settings');
  });

  it('renders every setting with its default, and the problems next to their field', () => {
    const html = renderToStaticMarkup(
      <GlobalSettingsForm
        draft={{ 'run.repeats': 11, 'run.mode': 'one-shot' }}
        saved={{}}
        hosts={hosts}
        problems={[
          { key: 'run.repeats', message: 'Repeats: use a whole number from 1 to 10.' },
          { key: null, message: 'Something general.' },
        ]}
        saving={false}
        savedNote={null}
        onChange={noop}
        onSave={noop}
      />,
    );
    for (const key of SETTING_KEYS) expect(html).toContain(settingDefinition(key).label);
    expect(html).toContain('Default: 3.');
    expect(html).toContain('Repeats: use a whole number from 1 to 10.');
    expect(html).toContain('Something general.');
    expect(html).toContain('Forced off: the run mode is one-shot.');
    expect(html).toContain('Reset to default');
    expect(html).toContain('Choose at each launch');
  });

  it('shows a preset with only its overrides and offers the preset-scoped settings to add', () => {
    const html = renderToStaticMarkup(
      <PresetEditor
        preset={{
          id: 'quick-look',
          name: 'Quick look',
          settings: { 'run.repeats': 1 },
          ignored: [],
          batchCount: 2,
          createdAt: '2026-11-26T12:00:00.000Z',
          updatedAt: '2026-11-26T12:00:00.000Z',
        }}
        draft={{ id: 'quick-look', name: 'Quick look', settings: { 'run.repeats': 1 } }}
        global={{}}
        hosts={hosts}
        problems={[]}
        busy={false}
        onChange={noop}
        onSave={noop}
        onDelete={noop}
        onCancel={noop}
      />,
    );
    expect(html).toContain('used by 2 batches');
    expect(html).toContain('Global: 3.');
    expect(html).toContain('Remove override');
    expect(html).toContain('>Judge panel</option>');
    expect(html).not.toContain('>Same-family judges</option>');
    expect(html).toContain('title="A preset that batches used cannot be deleted."');
  });
});
