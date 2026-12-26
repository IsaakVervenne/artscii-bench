import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { LaunchPreview } from '@artscii/shared/batches';
import type { Preset } from '@artscii/shared/settings';
import {
  EMPTY_DRAFT,
  baseSettings,
  sourceText,
  toRequest,
  toggleTarget,
  withSetting,
  withTargetEffort,
  withoutSetting,
  type LaunchDraft,
} from './form.ts';
import { LaunchForm, LaunchPage, type LaunchData } from './LaunchPage.tsx';

const quickLook: Preset = {
  id: 'quick-look',
  name: 'Quick look',
  settings: { 'run.repeats': 1 },
  ignored: [],
  batchCount: 0,
  createdAt: '2026-11-26T00:00:00.000Z',
  updatedAt: '2026-11-26T00:00:00.000Z',
};

const data: LaunchData = {
  options: {
    fake: true,
    hosts: [
      {
        id: 'fake-notebook',
        online: true,
        t3Version: 'v0.1.13',
        checkedAt: '2026-11-27T10:00:00.000Z',
        problem: null,
        instances: [
          {
            providerInstanceId: 'claudeAgent',
            harness: 'claudeAgent',
            authKind: 'subscription',
            accountLabel: 'Claude 4',
            accountUsable: true,
            models: [{ slug: 'claude-opus-5-5', family: 'claude', isDefault: true }],
            refusedModels: [],
            options: [{ id: 'effort', values: ['low', 'high'], default: 'high' }],
            limit: {
              accountLabel: 'Claude 4',
              state: 'NO-NEW',
              reason: '5 h at 65 % (NO-NEW from 60 %).',
              resetsAt: '2026-11-27T13:00:00.000Z',
              fiveHour: { usedPercent: 65, resetsAt: '2026-11-27T13:00:00.000Z' },
              week: { usedPercent: 71, resetsAt: '2026-11-30T08:00:00.000Z' },
              checkedAt: '2026-11-27T09:58:00.000Z',
              hosts: ['fake-notebook'],
              maxParallel: 1,
              running: 0,
            },
          },
          {
            providerInstanceId: 'claudeAgent_deepseek',
            harness: 'claudeAgent',
            authKind: 'custom-endpoint',
            accountLabel: 'DeepSeek',
            accountUsable: true,
            models: [{ slug: 'deepseek-flash', family: 'deepseek', isDefault: true }],
            refusedModels: [
              { slug: 'claude-opus-5-5', reason: 'a Claude slug on a custom endpoint' },
            ],
            options: [],
            limit: null,
          },
        ],
      },
      {
        id: 'fake-rack',
        online: false,
        t3Version: null,
        checkedAt: null,
        problem: 'T3 did not answer within 10 s.',
        instances: [],
      },
    ],
  },
  prompts: [
    {
      slug: 'tulip-bloom',
      tier: 'animated',
      versions: [
        {
          version: 1,
          label: 'tulip-bloom@v1',
          title: 'Tulip bloom',
          preambleVersion: 1,
          solidBackingOption: false,
          sha256: 'a'.repeat(64),
          releasedAt: '2026-11-26T00:00:00.000Z',
        },
      ],
    },
    {
      slug: 'owl-awakens',
      tier: 'interactive',
      versions: [
        {
          version: 1,
          label: 'owl-awakens@v1',
          title: 'Owl awakens',
          preambleVersion: 2,
          solidBackingOption: true,
          sha256: 'b'.repeat(64),
          releasedAt: '2026-12-03T00:00:00.000Z',
        },
      ],
    },
  ],
  presets: [quickLook],
  global: {},
};

const preview: LaunchPreview = {
  ok: false,
  problems: [
    {
      field: 'panel',
      message: 'Panel member claude-opus-5-5 (claude) cannot be resolved on host fake-notebook: …',
    },
  ],
  warnings: [],
  settings: null,
  sources: {},
  estimate: {
    prompts: 1,
    targets: 1,
    repeats: 1,
    runs: 1,
    workerTurns: 1,
    judgeRuns: 2,
    perAccount: [
      {
        hostId: 'fake-notebook',
        accountLabel: 'Claude 4',
        workerTurns: 1,
        judgeRuns: 0,
        limit: null,
        waitingTurns: 1,
        wait: {
          kind: 'limit',
          accountLabel: 'Claude 4',
          state: 'NO-NEW',
          reason: '5 h at 65 % (NO-NEW from 60 %).',
          until: '2026-11-27T13:00:00.000Z',
        },
      },
    ],
  },
  panel: [
    {
      member: {
        family: 'claude',
        model: 'claude-opus-5-5',
        level: 'high',
        accounts: ['Claude 1', 'Claude 2'],
      },
      ok: false,
      message: 'Panel member claude-opus-5-5 (claude) cannot be resolved on host fake-notebook: …',
    },
    {
      member: {
        family: 'gemini',
        model: 'gemini-4-neon',
        level: 'high',
        accounts: ['Antigravity'],
      },
      ok: true,
      judge: {
        hostId: 'fake-notebook',
        accountLabel: 'Antigravity',
        providerInstanceId: 'antigravity',
        harness: 'antigravity',
        model: 'gemini-4-neon',
        family: 'gemini',
        options: { thought_level: 'high' },
      },
    },
  ],
};

const noop = () => undefined;

describe('launch form helpers', () => {
  it('prefills from the preset and keeps only real overrides', () => {
    const base = baseSettings({}, quickLook);
    expect(base['run.repeats']).toBe(1);
    let draft = withSetting({ ...EMPTY_DRAFT, presetId: 'quick-look' }, base, 'run.repeats', 3);
    expect(draft.override).toEqual({ 'run.repeats': 3 });
    expect(sourceText('run.repeats', draft, {}, quickLook)).toBe('set for this batch');
    draft = withSetting(draft, base, 'run.repeats', 1);
    expect(draft.override).toEqual({});
    expect(sourceText('run.repeats', draft, {}, quickLook)).toBe('from preset "Quick look"');
    expect(sourceText('run.mode', draft, {}, quickLook)).toBe('default');
    expect(sourceText('run.mode', draft, { 'run.mode': 'one-shot' }, quickLook)).toBe(
      'from the global settings',
    );
  });

  it('clears the targets when the run host changes, and builds the request', () => {
    const base = baseSettings({}, null);
    const draft = {
      ...EMPTY_DRAFT,
      prompts: ['tulip-bloom@v1'],
      targets: ['claudeAgent/claude-opus-5-5'],
      note: '  first  ',
    };
    expect(toRequest(draft)).toEqual({
      presetId: null,
      override: {},
      prompts: [{ slug: 'tulip-bloom', version: 1 }],
      targets: [{ providerInstanceId: 'claudeAgent', model: 'claude-opus-5-5' }],
      note: 'first',
      judge: false,
    });
    expect(toRequest({ ...draft, judge: true }).judge).toBe(true);
    const moved = withSetting(
      withTargetEffort(draft, 'claudeAgent/claude-opus-5-5', 'high'),
      base,
      'host.runs',
      'fake-notebook',
    );
    expect(moved.targets).toEqual([]);
    expect(moved.efforts).toEqual({});
    expect(withoutSetting(moved, base, 'host.runs').override).toEqual({});
  });

  it("sends a target's own effort, the provider default as null, and nothing for the batch's effort", () => {
    const opus = 'claudeAgent/claude-opus-5-5';
    const haiku = 'claudeAgent/claude-haiku-5-5';
    const neon = 'antigravity/gemini-4-neon';
    let draft: LaunchDraft = { ...EMPTY_DRAFT, targets: [opus, haiku, neon] };
    draft = withTargetEffort(draft, opus, 'max');
    draft = withTargetEffort(draft, haiku, null);
    expect(toRequest(draft).targets).toEqual([
      { providerInstanceId: 'claudeAgent', model: 'claude-opus-5-5', effort: 'max' },
      { providerInstanceId: 'claudeAgent', model: 'claude-haiku-5-5', effort: null },
      { providerInstanceId: 'antigravity', model: 'gemini-4-neon' },
    ]);
    // Back to the batch's effort, and a dropped target forgets its own.
    expect(withTargetEffort(draft, opus, undefined).efforts).toEqual({ [haiku]: null });
    expect(toggleTarget(draft, opus).efforts).toEqual({ [haiku]: null });
    expect(toggleTarget(draft, opus).targets).toEqual([haiku, neon]);
  });
});

describe('launch page', () => {
  it('shows a loading state first', () => {
    expect(renderToStaticMarkup(<LaunchPage />)).toContain('Loading the launch options');
  });

  it('renders presets, prompts, the run host targets, the panel and the estimate', () => {
    const html = renderToStaticMarkup(
      <LaunchForm
        data={data}
        draft={{
          ...EMPTY_DRAFT,
          presetId: 'quick-look',
          override: { 'host.runs': 'fake-notebook', 'host.judges': 'fake-notebook' },
          prompts: ['tulip-bloom@v1'],
          targets: ['claudeAgent/claude-opus-5-5'],
          judge: true,
        }}
        preview={preview}
        checking={false}
        launching={false}
        launchError={null}
        onChange={noop}
        onLaunch={noop}
      />,
    );
    expect(html).toContain('The fake launcher is on');
    expect(html).toContain('Quick look');
    expect(html).toContain('tulip-bloom@v1');
    expect(html).toContain('fake-rack (offline)');
    expect(html).toContain('claude-opus-5-5');
    expect(html).toContain('Not offered: claude-opus-5-5 (a Claude slug on a custom endpoint)');
    expect(html).toContain('from preset &quot;Quick look&quot;');
    expect(html).toContain('set for this batch');
    expect(html).toContain('cannot be resolved on host fake-notebook');
    // Ids sit in their own element (components/Id.tsx), so this line is read as text.
    expect(html.replace(/<[^>]+>/g, '')).toContain(
      '→ Antigravity on fake-notebook (antigravity, thought_level=high)',
    );
    expect(html).toContain('2 judge runs when the panel scores the batch');
    expect(html).toContain('The batch cannot be launched until the problems above are fixed.');
    // The account's limit state next to its targets, and which turns of the batch would wait.
    expect(html).toContain('<span class="limit-badge" data-state="NO-NEW">NO-NEW</span>');
    expect(html).toContain('5 h 65 %, week 71 %');
    expect(html).toContain('No limit report from a runner yet.');
    expect(html).toContain('<td class="launch__waits">1 of 1</td>');
    expect(html).toContain(
      '<td colSpan="6">Waits on the limit of Claude 4: 5 h at 65 % (NO-NEW from 60 %).',
    );
    // A refused preview disables the launch button.
    expect(html).toMatch(/<button type="submit" disabled="">Launch 1 run<\/button>/);
  });

  it("offers a picked target's effort: the batch's, the provider default and the instance's levels", () => {
    const html = renderToStaticMarkup(
      <LaunchForm
        data={data}
        draft={{
          ...EMPTY_DRAFT,
          override: { 'host.runs': 'fake-notebook', 'run.effort': 'high' },
          targets: ['claudeAgent/claude-opus-5-5', 'claudeAgent_deepseek/deepseek-flash'],
          efforts: { 'claudeAgent/claude-opus-5-5': 'low' },
        }}
        preview={{
          ...preview,
          ok: true,
          problems: [],
          warnings: [
            {
              field: 'targets',
              message:
                'deepseek-flash on DeepSeek (claudeAgent_deepseek) takes no reasoning effort.',
            },
          ],
        }}
        checking={false}
        launching={false}
        launchError={null}
        onChange={noop}
        onLaunch={noop}
      />,
    );
    const text = html.replace(/<[^>]+>/g, '|');
    expect(html).toContain('aria-label="Reasoning effort for claude-opus-5-5 on Claude 4"');
    expect(html).toMatch(/<option value="v:low" selected="">low<\/option>/);
    expect(text).toContain('Batch effort (high)');
    expect(text).toContain('Provider default (high)');
    // An instance that takes no effort offers only the two fixed choices, the batch's selected.
    expect(html).toMatch(
      /aria-label="Reasoning effort for deepseek-flash on DeepSeek"><option value="batch" selected="">Batch effort \(high\)<\/option><option value="default">Provider default<\/option><\/select>/,
    );
    // The batch effort's own field, and the warning next to the targets.
    expect(html).toMatch(
      /<select id="launch-effort">.*<option value="high" selected="">high<\/option>/,
    );
    expect(html).toContain('<p class="launch__warning">deepseek-flash on DeepSeek');
  });

  it('shows an unresolved panel member as information, not a problem, when the batch does not judge', () => {
    const render = (judge: boolean) =>
      renderToStaticMarkup(
        <LaunchForm
          data={data}
          draft={{
            ...EMPTY_DRAFT,
            override: { 'host.runs': 'fake-notebook', 'host.judges': 'fake-notebook' },
            judge,
          }}
          preview={judge ? preview : { ...preview, ok: true, problems: [] }}
          checking={false}
          launching={false}
          launchError={null}
          onChange={noop}
          onLaunch={noop}
        />,
      );
    const off = render(false);
    expect(off).toMatch(/<input id="launch-judge" type="checkbox"\/>/);
    expect(off).toContain(
      'This batch does not judge, so it launches however the panel below stands.',
    );
    expect(off).toMatch(
      /<span class="launch__hint">Panel member claude-opus-5-5 \(claude\) cannot be resolved/,
    );
    expect(off).toContain('and no judge runs: the batch does not judge.');
    expect(off).not.toContain('The batch cannot be launched until the problems above are fixed.');
    const on = render(true);
    expect(on).toMatch(/<input id="launch-judge" type="checkbox" checked=""\/>/);
    expect(on).toMatch(
      /<span class="launch__problem">Panel member claude-opus-5-5 \(claude\) cannot be resolved/,
    );
    expect(on).toContain('The batch cannot be launched until the problems above are fixed.');
  });

  it('shows an offline run host once, at the host field, and other warnings under the estimate', () => {
    const offline =
      'Host fake-rack is offline (T3 did not answer within 10 s.). The runs stay queued until T3 answers there.';
    const judges =
      'The judge host fake-rack is offline; judge runs will wait until T3 answers there.';
    const html = renderToStaticMarkup(
      <LaunchForm
        data={data}
        draft={{
          ...EMPTY_DRAFT,
          override: { 'host.runs': 'fake-rack', 'host.judges': 'fake-rack' },
        }}
        preview={{
          ...preview,
          warnings: [
            { field: 'host.runs', message: offline },
            { field: 'host.judges', message: judges },
          ],
        }}
        checking={false}
        launching={false}
        launchError={null}
        onChange={noop}
        onLaunch={noop}
      />,
    );
    const text = html.replace(/<[^>]+>/g, '');
    // The dialog said it twice, once from the host list and once from the server's list.
    expect(text.split('is offline').length - 1).toBe(2);
    expect(text.split(offline).length - 1).toBe(1);
    expect(text.split(judges).length - 1).toBe(1);
    // The run host's warning stands in the Runs fieldset, before the targets; the judge host's after the note.
    const runsAt = html.indexOf(offline);
    expect(runsAt).toBeGreaterThan(html.indexOf('<legend>Runs</legend>'));
    expect(runsAt).toBeLessThan(html.indexOf('aria-label="Targets"'));
    expect(html.indexOf(judges)).toBeGreaterThan(html.indexOf('id="launch-note"'));
  });

  it('turns web search and subagents off in one-shot mode', () => {
    const html = renderToStaticMarkup(
      <LaunchForm
        data={data}
        draft={{ ...EMPTY_DRAFT, override: { 'run.mode': 'one-shot' } }}
        preview={null}
        checking
        launching={false}
        launchError={null}
        onChange={noop}
        onLaunch={noop}
      />,
    );
    expect(html.match(/off in one-shot mode/g)).toHaveLength(2);
    expect(html).toContain('Pick a host for runs to see its targets.');
    expect(html).toContain('Checking…');
  });

  // The option stays on in one-shot mode, says what the prompt tells the model, and names the picked prompts
  // whose preamble has no such rule.
  it('shows the solid-backing option and the picked prompts it does not reach', () => {
    const form = (draft: LaunchDraft) =>
      renderToStaticMarkup(
        <LaunchForm
          data={data}
          draft={draft}
          preview={null}
          checking={false}
          launching={false}
          launchError={null}
          onChange={noop}
          onLaunch={noop}
        />,
      );
    const off = form({ ...EMPTY_DRAFT, prompts: ['owl-awakens@v1'] });
    expect(off).toMatch(/<input id="launch-run.solidBacking" type="checkbox"\/>/);
    expect(off).toContain('The prompt forbids solid colour under the glyphs.');
    expect(off).not.toContain('Not for');
    const on = form({
      ...EMPTY_DRAFT,
      override: { 'run.solidBacking': true, 'run.mode': 'one-shot' },
      prompts: ['owl-awakens@v1', 'tulip-bloom@v1'],
    });
    expect(on).toMatch(/<input id="launch-run.solidBacking" type="checkbox" checked=""\/>/);
    expect(on).toContain('The prompt allows solid colour under the glyphs.');
    expect(on).toContain(
      'Not for tulip-bloom@v1: its preamble has no such rule, so the prompt says nothing about it.',
    );
  });

  it('says what to do when no host has a runner', () => {
    const html = renderToStaticMarkup(
      <LaunchForm
        data={{ ...data, options: { fake: false, hosts: [] } }}
        draft={EMPTY_DRAFT}
        preview={null}
        checking={false}
        launching={false}
        launchError={null}
        onChange={noop}
        onLaunch={noop}
      />,
    );
    expect(html).toContain('No T3 host has a runner yet');
    expect(html).toContain('ARTSCII_FAKE_LAUNCHER=1');
  });

  it('shows an instance on a not-used account without its models, with where to undo it', () => {
    const host = data.options.hosts[0]!;
    const accountFour = host.instances[0]!;
    const notUsed = {
      ...data,
      options: {
        ...data.options,
        hosts: [
          {
            ...host,
            instances: [
              accountFour,
              {
                ...accountFour,
                providerInstanceId: 'claudeAgent_claude_5',
                accountLabel: 'Claude 1',
                accountUsable: false,
              },
            ],
          },
          ...data.options.hosts.slice(1),
        ],
      },
    };
    const html = renderToStaticMarkup(
      <LaunchForm
        data={notUsed}
        draft={{ ...EMPTY_DRAFT, override: { 'host.runs': 'fake-notebook' } }}
        preview={null}
        checking={false}
        launching={false}
        launchError={null}
        onChange={noop}
        onLaunch={noop}
      />,
    );
    const card = html.slice(html.indexOf('data-not-used="true"'));
    expect(card).toContain('Claude 1');
    expect(card).toContain('This account is marked not used in');
    expect(card).toContain('href="#/settings">Settings → Accounts</a>');
    // Claude 4 keeps its model checkbox; Claude 1 offers none and shows no limit line.
    expect(html.match(/type="checkbox"/g)?.length).toBe(
      renderToStaticMarkup(
        <LaunchForm
          data={{
            ...notUsed,
            options: { ...notUsed.options, hosts: [{ ...host, instances: [accountFour] }] },
          }}
          draft={{ ...EMPTY_DRAFT, override: { 'host.runs': 'fake-notebook' } }}
          preview={null}
          checking={false}
          launching={false}
          launchError={null}
          onChange={noop}
          onLaunch={noop}
        />,
      ).match(/type="checkbox"/g)?.length,
    );
  });
});
