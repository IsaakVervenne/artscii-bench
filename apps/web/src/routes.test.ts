import { describe, expect, it } from 'vitest';
import {
  boardBatchHref,
  exportHref,
  outputsHref,
  parseRoute,
  promptsHref,
  promptVersionHref,
  resultsViewHref,
  scoringSeedHref,
} from './routes.ts';

describe('parseRoute', () => {
  it('maps the hash to a page', () => {
    expect(parseRoute('')).toEqual({ page: 'home' });
    expect(parseRoute('#/')).toEqual({ page: 'home' });
    expect(parseRoute('#/runs/new')).toEqual({ page: 'new-run' });
    expect(parseRoute('#/settings')).toEqual({ page: 'settings' });
    expect(parseRoute('#/launch')).toEqual({ page: 'launch' });
    expect(parseRoute('#/board')).toEqual({ page: 'board', batchId: null });
    expect(parseRoute(boardBatchHref('01BATCH'))).toEqual({ page: 'board', batchId: '01BATCH' });
    expect(parseRoute('#/board?batch=a%3Cb')).toEqual({ page: 'board', batchId: null });
    expect(parseRoute('#/outputs/01ABC')).toEqual({ page: 'outputs', ids: ['01ABC'] });
    expect(parseRoute(outputsHref(['01A', '01B']))).toEqual({
      page: 'outputs',
      ids: ['01A', '01B'],
    });
  });

  it('maps the export page of one output, and refuses an id that is not one', () => {
    expect(parseRoute(exportHref('01ABC'))).toEqual({ page: 'export', outputId: '01ABC' });
    expect(parseRoute('#/export/a.b')).toEqual({ page: 'unknown' });
    expect(parseRoute('#/export/01A,01B')).toEqual({ page: 'unknown' });
    expect(parseRoute('#/export/')).toEqual({ page: 'unknown' });
  });

  it('refuses ids that are not output ids and more than four outputs', () => {
    expect(parseRoute('#/outputs/a.b')).toEqual({ page: 'unknown' });
    expect(parseRoute('#/outputs/a,b,c,d,e')).toEqual({ page: 'unknown' });
    expect(parseRoute('#/nope')).toEqual({ page: 'unknown' });
  });

  it('maps the scoring page with and without a seed, and refuses a seed that is not one', () => {
    expect(parseRoute('#/scoring')).toEqual({ page: 'scoring', seed: null });
    expect(parseRoute(scoringSeedHref('k3x9_a-B'))).toEqual({ page: 'scoring', seed: 'k3x9_a-B' });
    expect(parseRoute('#/scoring/a.b')).toEqual({ page: 'unknown' });
    expect(parseRoute('#/scoring/a/b')).toEqual({ page: 'unknown' });
  });

  it('maps the results page with its filter and opened bar, and falls back to the defaults', () => {
    const defaults = { page: 'results', filter: { mode: 'one-shot', round: 0 }, cell: null };
    expect(parseRoute('#/results')).toEqual(defaults);
    expect(parseRoute('#/results?mode=both&round=-1')).toEqual(defaults);
    expect(parseRoute('#/results?round=1.5')).toEqual(defaults);
    const cell = { prompt: 'tulip-bloom@v1', targetId: '01TARGET' };
    expect(parseRoute(resultsViewHref({ mode: 'agentic', round: 2 }, cell))).toEqual({
      page: 'results',
      filter: { mode: 'agentic', round: 2 },
      cell,
    });
    expect(parseRoute(resultsViewHref({ mode: 'agentic', round: 0 }))).toMatchObject({
      cell: null,
    });
  });
  it('maps the Prompts page and a version with its variant, and refuses a label that is not one', () => {
    expect(parseRoute(promptsHref)).toEqual({ page: 'prompts' });
    expect(parseRoute(promptVersionHref('koi-pond@v2'))).toEqual({
      page: 'prompt-version',
      label: 'koi-pond@v2',
      variant: null,
    });
    expect(parseRoute(promptVersionHref('koi-pond@v2', 'agentic/web-on/subagents-off'))).toEqual({
      page: 'prompt-version',
      label: 'koi-pond@v2',
      variant: 'agentic/web-on/subagents-off',
    });
    for (const bad of [
      '#/prompts/koi-pond',
      '#/prompts/Koi@v1',
      '#/prompts/koi-pond@v0',
      '#/prompts/a/b',
    ]) {
      expect(parseRoute(bad), bad).toEqual({ page: 'unknown' });
    }
  });

  it('keeps the results narrowed to one prompt version through its links, and drops a label that is not one', () => {
    const only = { mode: 'agentic' as const, round: 1, only: 'tulip-bloom@v1' };
    expect(parseRoute(resultsViewHref(only))).toEqual({
      page: 'results',
      filter: only,
      cell: null,
    });
    const cell = { prompt: 'tulip-bloom@v1', targetId: '01TARGET' };
    expect(parseRoute(resultsViewHref(only, cell))).toEqual({
      page: 'results',
      filter: only,
      cell,
    });
    expect(parseRoute('#/results?only=%3Cb%3E')).toEqual({
      page: 'results',
      filter: { mode: 'one-shot', round: 0 },
      cell: null,
    });
  });
});
