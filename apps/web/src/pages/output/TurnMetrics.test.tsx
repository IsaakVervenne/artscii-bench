import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { HostConfig } from '@artscii/shared/host-config';
import type { TurnMetricsView } from '@artscii/shared/metrics';
import { formatDuration, hostConfigSummary, TurnMetrics, TurnMetricsList } from './TurnMetrics.tsx';

const NBSP = '\u00a0';

const BASE: TurnMetricsView = {
  outputId: '01OUT',
  turnId: '01TURN',
  hostKind: 't3',
  requestedAt: '2026-11-27T10:00:00.100Z',
  startedAt: '2026-11-27T10:00:00.250Z',
  completedAt: '2026-11-27T10:00:10.200Z',
  wallMs: 25_000,
  limitBefore: {
    checkedAt: '2026-11-27T09:58:00.000Z',
    fiveHour: { usedPercent: 12, resetsAt: null },
    week: { usedPercent: 40, resetsAt: null },
    unavailable: null,
  },
  limitAfter: {
    checkedAt: '2026-11-27T10:01:00.000Z',
    fiveHour: { usedPercent: 14, resetsAt: null },
    week: { usedPercent: 41, resetsAt: null },
    unavailable: null,
  },
  ranAloneOnAccount: true,
  tokens: {
    inputTokens: 115555,
    cachedInputTokens: 84040,
    cacheCreationTokens: 31511,
    reasoningTokens: 149,
    outputTokens: 432,
    usageStatus: 'complete',
    usageScope: 'main_agent',
    hasSubagents: false,
    models: ['claude-haiku-5-5'],
    providerTurns: 1,
  },
  toolCounts: {
    total: 4,
    failed: 1,
    byKind: { dynamic_tool: 2, command_execution: 1, file_change: 1 },
    byTool: { Read: 2 },
  },
  webUsed: false,
  subagentsUsed: false,
  reportedModel: 'claude-haiku-5-5',
  hostConfig: null,
  requestedOptions: { effort: 'high' },
  reportedOptions: { effort: 'high', fastMode: 'false' },
  webAllowed: false,
  subagentsAllowed: false,
  subagentsWhileOff: false,
  webWhileOff: false,
  collectedLateAt: null,
};

const html = (m: Partial<TurnMetricsView>) =>
  // No-break spaces join numbers to units; the content checks below read them as plain spaces.
  renderToStaticMarkup(<TurnMetricsList metrics={{ ...BASE, ...m }} />).replaceAll(NBSP, ' ');

describe('turn metrics on the output view', () => {
  it('shows wall time, T3 times, tokens, tools, limits and the reported model', () => {
    const out = html({});
    expect(out).toContain('25 s');
    expect(out).toContain('waited 150 ms, ran 9.9 s');
    expect(out).toContain(
      '115,555 in (84,040 cached, 31,511 cache write) · 432 out · 149 reasoning',
    );
    expect(out).toContain('4 calls: Read 2, file edit 1, shell 1; 1 failed');
    // Plain gets the tool list as one string, as before themes.
    expect(out).not.toContain('id-text');
    expect(out).toContain('5 h 12 % → 14 % (+2), week 40 % → 41 % (+1)');
    expect(out).toContain('not used (off for this run)');
    expect(out).toContain('claude-haiku-5-5');
    expect(out).not.toContain('turn-metrics__flag');
  });

  it('shows the effort the run asked for and the options T3 recorded', () => {
    const out = html({});
    expect(out).toContain('<dt>Effort</dt>');
    expect(out).toContain('>effort high</dd>');
    expect(out).toContain('effort high, fastMode false');
    expect(out).not.toContain('turn-metrics__flag');

    const antigravity = html({
      requestedOptions: { thought_level: 'high' },
      reportedOptions: { thought_level: 'low' },
      reportedModel: 'gemini-4-neon-low',
    });
    expect(antigravity).toContain('T3 recorded other options than asked: thought_level.');
    expect(antigravity).toContain('turn-metrics__warn');
    expect(antigravity).toContain('thought_level low');

    // A provider default T3 filled in is no difference: the run asked for nothing.
    const filled = html({ requestedOptions: {}, reportedOptions: { effort: 'high' } });
    expect(filled).toContain('provider default');
    expect(filled).not.toContain('turn-metrics__flag');

    const unknown = html({ requestedOptions: null, reportedOptions: null });
    expect(unknown).toContain('effort unknown');
    expect(unknown).toContain('<dt>T3 options</dt>');
    expect(unknown).toMatch(/T3 options<\/dt><dd[^>]*>not recorded/);
    expect(html({ reportedOptions: {} })).toMatch(/T3 options<\/dt><dd[^>]*>no option/);
  });

  it('flags subagents used while off, and marks web use while off', () => {
    const out = html({
      subagentsUsed: true,
      subagentsWhileOff: true,
      webUsed: true,
      webWhileOff: true,
    });
    expect(out).toContain('used subagents although they were off');
    expect(out.match(/turn-metrics__warn/g)).toHaveLength(2);
  });

  it('says when the turn finished after the timeout and was collected late', () => {
    const out = html({ wallMs: 32 * 60_000 + 41_000, collectedLateAt: '2026-12-03T20:13:00.000Z' });
    expect(out).toContain('turn-metrics__flag');
    expect(out).toMatch(
      /This turn finished after the timeout \(33 min\): the runner had given up on it, then collected its answer at 2026-12-03 \d\d:13\./,
    );
    expect(html({})).not.toContain('finished after the timeout');
  });

  it('gives no limit change when other turns shared the account, and says so', () => {
    const out = html({ ranAloneOnAccount: false });
    expect(out).toContain('5 h 12 % → 14 %,');
    expect(out).not.toContain('(+2)');
    expect(out).toContain('other turns ran on this account meanwhile');
  });

  it('says what was not recorded, and why limits are missing', () => {
    const out = html({
      startedAt: null,
      completedAt: null,
      wallMs: null,
      tokens: null,
      toolCounts: null,
      webUsed: null,
      subagentsUsed: null,
      reportedModel: null,
      limitBefore: { checkedAt: null, fiveHour: null, week: null, unavailable: 'unsupported' },
      limitAfter: null,
    });
    expect(out.match(/not recorded/g)?.length).toBeGreaterThanOrEqual(6);
    expect(out).toContain('not available (unsupported)');
    expect(html({ tokens: { ...BASE.tokens!, usageStatus: 'unavailable' } })).toContain(
      'usage unavailable',
    );
  });

  it('shows the host config by its short hash, what it covers and the files on demand', () => {
    const config: HostConfig = {
      scheme: 'claudeAgent@1',
      sha256: `0123456789ab${'0'.repeat(52)}`,
      entries: [
        { kind: 'instructions', name: '~/.claude/CLAUDE.md', sha256: 'a'.repeat(64), files: 1 },
        {
          kind: 'import',
          name: '~/code/agent-notes/global/AGENTS.md',
          sha256: 'b'.repeat(64),
          files: 1,
        },
        { kind: 'skill', name: '~/.claude/skills/shots/', sha256: 'c'.repeat(64), files: 4 },
      ],
      truncated: false,
    };
    const out = html({ hostConfig: config });
    expect(out).toContain('Host config');
    expect(out).toContain('<code>0123456789ab</code> · 2 instruction files, 1 skill');
    expect(out).toContain('<summary>Files</summary>');
    expect(out).toContain('~/.claude/skills/shots/ <code>cccccccccccc</code> · 4 files');
    expect(out).toContain('claudeAgent@1');
    // Another host config reads differently at a glance.
    const other = html({ hostConfig: { ...config, sha256: `fedcba987654${'0'.repeat(52)}` } });
    expect(other).toContain('<code>fedcba987654</code>');
    expect(other).not.toContain('0123456789ab');
    // A host without global config still has a hash, and says so; a cut-off fingerprint says it is partial.
    const bare = html({ hostConfig: { ...config, entries: [], truncated: true } });
    expect(bare).toContain('no global files (partial: some files left out)');
    expect(bare).not.toContain('<details');
    expect(hostConfigSummary({ ...config, entries: [config.entries[2]!] })).toBe('1 skill');
  });

  it('formats durations', () => {
    expect(formatDuration(850)).toBe(`850${NBSP}ms`);
    expect(formatDuration(9_900)).toBe(`9.9${NBSP}s`);
    expect(formatDuration(125_000)).toBe(`2${NBSP}min 05${NBSP}s`);
  });

  it('shows nothing before the metrics arrive', () => {
    expect(renderToStaticMarkup(<TurnMetrics outputId="01OUT" />)).toBe('');
  });
});
