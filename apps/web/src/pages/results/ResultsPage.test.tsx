import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  cellKey,
  type Results,
  type ResultsCell,
  type ResultsTarget,
} from '@artscii/shared/results';
import { parseRoute, resultsViewHref } from '../../routes.ts';
import { ResultsChart } from './ResultsChart.tsx';
import { cellText, onlyPrompt, ResultsPage, resultsApiPath } from './ResultsPage.tsx';
import { formatMean, seriesColor } from './format.ts';

const target = (id: string, model: string): ResultsTarget => ({
  id,
  label: `manual / ${model}`,
  model,
  family: 'other',
  hostKind: 'manual',
  options: null,
});

const scored: ResultsCell = {
  prompt: 'tulip-bloom@v1',
  targetId: 'T1',
  mean: 75,
  n: 2,
  outputs: [
    { id: 'O1', createdAt: '2026-11-26T10:00:00.000Z', overall: 100 },
    { id: 'O2', createdAt: '2026-11-26T10:05:00.000Z', overall: 50 },
  ],
};
const unscored: ResultsCell = {
  prompt: 'tulip-bloom@v1',
  targetId: 'T2',
  mean: null,
  n: 0,
  outputs: [{ id: 'O3', createdAt: '2026-11-26T10:10:00.000Z', overall: null }],
};

describe('results page', () => {
  it('shows a loading state before data arrives', () => {
    const html = renderToStaticMarkup(
      <ResultsPage filter={{ mode: 'one-shot', round: 0 }} cell={null} />,
    );
    expect(html).toContain('Loading the results');
    expect(html).toContain('<select');
  });

  it('asks the API for the filter it shows', () => {
    expect(resultsApiPath({ mode: 'agentic', round: 2 })).toBe('/api/results?mode=agentic&round=2');
  });

  it('writes a cell as mean and n, or as not scored with its output count', () => {
    expect(cellText(scored)).toBe('75.0 · n=2');
    expect(cellText(unscored)).toBe('not scored (1 output)');
    expect(formatMean(53.5714)).toBe('53.6');
  });

  it('narrows to one prompt version for the Prompts page, and asks the API for every prompt', () => {
    const koi: ResultsCell = { ...unscored, prompt: 'koi-pond@v1', targetId: 'T1' };
    const results: Results = {
      mode: 'agentic',
      round: 0,
      rubricVersion: 1,
      rounds: [0],
      prompts: [
        { label: 'koi-pond@v1', slug: 'koi-pond', version: 1, title: 'Koi', tier: 'interactive' },
        { label: 'tulip-bloom@v1', slug: 'tulip-bloom', version: 1, title: 'T', tier: 'animated' },
      ],
      targets: [target('T1', 'model-a'), target('T2', 'model-b')],
      cells: [scored, unscored, koi],
    };
    expect(onlyPrompt(results, undefined)).toBe(results);
    const only = onlyPrompt(results, 'koi-pond@v1');
    expect(only.prompts.map((p) => p.label)).toEqual(['koi-pond@v1']);
    expect(only.cells).toEqual([koi]);
    expect(resultsApiPath({ mode: 'agentic', round: 0, only: 'koi-pond@v1' })).toBe(
      '/api/results?mode=agentic&round=0',
    );
    const html = renderToStaticMarkup(
      <ResultsPage filter={{ mode: 'agentic', round: 0, only: 'koi-pond@v1' }} cell={null} />,
    ).replace(/<!-- -->/g, '');
    expect(html).toContain('Only koi-pond@v1.');
    expect(html).toContain('href="#/results?mode=agentic&amp;round=0">Show every prompt');
    expect(html).toContain('href="#/prompts/koi-pond@v1">Its prompt text');
  });

  it('colours a target by its slot and gives a ninth target the neutral colour', () => {
    expect(seriesColor(0)).toBe('var(--results-series-1)');
    expect(seriesColor(7)).toBe('var(--results-series-8)');
    expect(seriesColor(8)).toBe('var(--results-series-other)');
  });
});

describe('results chart', () => {
  const filter = { mode: 'one-shot' as const, round: 0 };
  const targets = [target('T1', 'model-a'), target('T2', 'model-b')];
  const html = renderToStaticMarkup(
    <ResultsChart
      filter={filter}
      prompts={['tulip-bloom@v1']}
      targets={targets}
      slotOf={
        new Map([
          ['T1', 0],
          ['T2', 1],
        ])
      }
      cells={new Map([scored, unscored].map((c) => [cellKey(c.prompt, c.targetId), c]))}
      selected={{ prompt: 'tulip-bloom@v1', targetId: 'T1' }}
    />,
  );

  it('makes every bar, scored or not, a link to the outputs behind it', () => {
    const hrefs = [...html.matchAll(/<a href="([^"]+)"/g)].map((m) => m[1]!.replace(/&amp;/g, '&'));
    expect(hrefs).toEqual([
      resultsViewHref(filter, { prompt: 'tulip-bloom@v1', targetId: 'T1' }),
      resultsViewHref(filter, { prompt: 'tulip-bloom@v1', targetId: 'T2' }),
    ]);
    for (const href of hrefs) {
      expect(parseRoute(href)).toMatchObject({
        page: 'results',
        cell: { prompt: 'tulip-bloom@v1' },
      });
    }
  });

  it('names a T3 target with its effort, so two efforts never read as one target', () => {
    const t3 = (id: string, options: Record<string, string>): ResultsTarget => ({
      id,
      label: 'notebook / Claude 4 / claude-opus-5-5',
      model: 'claude-opus-5-5',
      family: 'claude',
      hostKind: 't3',
      options,
    });
    const both = renderToStaticMarkup(
      <ResultsChart
        filter={filter}
        prompts={['tulip-bloom@v1']}
        targets={[t3('T1', {}), t3('T2', { effort: 'high' })]}
        slotOf={
          new Map([
            ['T1', 0],
            ['T2', 1],
          ])
        }
        cells={new Map([scored, unscored].map((c) => [cellKey(c.prompt, c.targetId), c]))}
        selected={null}
      />,
    );
    expect(both).toContain('notebook / Claude 4 / claude-opus-5-5 · provider default: mean 75.0');
    expect(both).toContain('notebook / Claude 4 / claude-opus-5-5 · effort high: not scored yet');
  });

  it('names each bar for screen readers and hover, and marks the selected one', () => {
    expect(html).toContain('tulip-bloom@v1, manual / model-a: mean 75.0, n 2 of 2 outputs');
    expect(html).toContain('tulip-bloom@v1, manual / model-b: not scored yet, 1 output');
    expect(html).toContain('results-chart__bar--selected');
    expect(html).toContain('var(--results-series-2)');
  });
});
