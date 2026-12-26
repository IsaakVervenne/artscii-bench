import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ManualRunPage } from './manual-run/ManualRunPage.tsx';
import { OutputPage } from './output/OutputPage.tsx';
import { RunFlagControl } from './output/RunFlagControl.tsx';
import { RunList } from './output/RunList.tsx';
import { formatOverall, ScoringPage } from './scoring/ScoringPage.tsx';

// Server-side markup only shows the first paint; the data arrives through effects in a browser.
describe('pages', () => {
  it('shows loading states and no iframe before data arrives', () => {
    expect(renderToStaticMarkup(<ManualRunPage />)).toContain('Loading the prompts');
    expect(renderToStaticMarkup(<RunList />)).toContain('Loading the runs');
    const outputs = renderToStaticMarkup(<OutputPage ids={['01A', '01B']} />);
    expect(outputs).toContain('output-page__grid');
    expect(outputs).not.toContain('<iframe');
  });

  it('offers the mistake flag on manual runs only, and shows a flag with its reason and an undo', () => {
    const noop = () => undefined;
    expect(
      renderToStaticMarkup(
        <RunFlagControl runId="01R" hostKind="manual" flag={null} onChange={noop} />,
      ),
    ).toContain('Flag as entered by mistake');
    expect(
      renderToStaticMarkup(
        <RunFlagControl runId="01R" hostKind="t3" flag={null} onChange={noop} />,
      ),
    ).toBe('');
    const flagged = renderToStaticMarkup(
      <RunFlagControl
        runId="01R"
        hostKind="manual"
        flag={{ at: '2026-11-26T12:00:00.000Z', reason: 'wrong prompt version' }}
        onChange={noop}
      />,
    );
    expect(flagged).toContain('Flagged as entered by mistake on 2026-11-26');
    expect(flagged).toContain(': wrong prompt version');
    expect(flagged).toContain('Undo');
  });
});

describe('scoring page', () => {
  it('shows a loading state first, and asks for a seed when the hash has none', () => {
    expect(renderToStaticMarkup(<ScoringPage seed="abc" />)).toContain(
      'Loading the outputs to score',
    );
    expect(renderToStaticMarkup(<ScoringPage seed={null} />)).toContain('Shuffling');
  });

  it('formats the overall score with at most one decimal', () => {
    expect(formatOverall(53.5714)).toBe('53.6');
    expect(formatOverall(75)).toBe('75');
  });
});
