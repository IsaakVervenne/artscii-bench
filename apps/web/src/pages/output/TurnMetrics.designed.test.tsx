import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { TurnMetricsView } from '@artscii/shared/metrics';

// A designed theme is on: ids get their own element (components/Id.tsx).
vi.mock('../../themes/layout.ts', () => ({ useDesignedTheme: () => true }));

const { TurnMetricsList } = await import('./TurnMetrics.tsx');

const METRICS = {
  outputId: '01OUT',
  turnId: '01TURN',
  hostKind: 't3',
  requestedAt: null,
  startedAt: null,
  completedAt: null,
  wallMs: null,
  limitBefore: { checkedAt: null, fiveHour: null, week: null, unavailable: 'unsupported' },
  limitAfter: null,
  ranAloneOnAccount: true,
  tokens: null,
  toolCounts: {
    total: 3,
    failed: 0,
    byKind: { dynamic_tool: 2, command_execution: 1 },
    byTool: { 'mcp__t3-code__delegate_task': 2 },
  },
  webUsed: null,
  subagentsUsed: null,
  reportedModel: null,
  hostConfig: null,
  webAllowed: false,
  subagentsAllowed: false,
  subagentsWhileOff: false,
  webWhileOff: false,
  collectedLateAt: null,
} as unknown as TurnMetricsView;

describe('turn metrics in a designed theme', () => {
  it('keeps a tool name whole: it never breaks at a hyphen in the narrow readout', () => {
    const out = renderToStaticMarkup(<TurnMetricsList metrics={METRICS} />);
    expect(out).toContain('<span class="id-text">mcp__t3-code__delegate_task\u00a02</span>');
    expect(out).toContain('<span class="id-text">shell\u00a01</span>');
    expect(out.replaceAll(' ', ' ').replace(/<[^>]+>/g, '')).toContain(
      '3 calls: mcp__t3-code__delegate_task 2, shell 1',
    );
  });
});
