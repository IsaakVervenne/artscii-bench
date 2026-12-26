import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { RunSummary } from '@artscii/shared/runs';
import { RunRow } from './RunList.tsx';

function summary(overrides: Partial<RunSummary>): RunSummary {
  return {
    id: '01RUN',
    batchId: '01BATCH',
    createdAt: '2026-12-03T10:00:00.000Z',
    promptLabel: 'tulip-bloom@v1',
    promptTitle: 'Tulip bloom',
    mode: 'one-shot',
    webAllowed: false,
    subagentsAllowed: false,
    solidBackingAllowed: null,
    purpose: 'generate',
    status: 'done',
    error: null,
    target: {
      id: '01TARGET',
      hostId: 'manual',
      hostKind: 'manual',
      accountId: null,
      providerInstanceId: null,
      harness: null,
      model: 'claude-opus-5-5',
      family: 'claude',
      label: 'claude-opus-5-5',
    },
    outputId: '01OUTPUT',
    judgedOutputId: null,
    flag: null,
    ...overrides,
  };
}

const row = (run: RunSummary, designed = false) =>
  renderToStaticMarkup(
    <table>
      <tbody>
        <RunRow run={run} designed={designed} picked={false} onPick={() => {}} onFlag={() => {}} />
      </tbody>
    </table>,
  );

// A judge run as the judge store queues it (ADR 0019): on a T3 host, no output, the judged output's prompt.
const judgeRun = summary({
  id: '01JUDGERUN',
  purpose: 'judge',
  outputId: null,
  judgedOutputId: '01JUDGED',
  target: {
    ...summary({}).target,
    hostId: 'studio',
    hostKind: 't3',
    providerInstanceId: 'claudeAgent_claude_5',
    harness: 'claude-code',
  },
});

describe('RunRow', () => {
  // A run on a preamble with the rule says which way it went; a v1 run says nothing about it.
  it('names the solid-backing choice only for a run whose prompt had the rule', () => {
    expect(row(summary({}))).toContain('one-shot, web off, subagents off</td>');
    expect(row(summary({ solidBackingAllowed: true }))).toContain(
      'one-shot, web off, subagents off, solid backing on</td>',
    );
    expect(row(summary({ solidBackingAllowed: false }))).toContain('solid backing off');
  });

  it('shows a generate run untagged, with its output to open and compare', () => {
    const html = row(summary({}));
    expect(html).toContain('data-purpose="generate"');
    expect(html).not.toContain('run-list__kind');
    expect(html).toContain('href="#/outputs/01OUTPUT">Open</a>');
    expect(html).toContain('type="checkbox"');
    expect(html).toContain('Flag as entered by mistake');
  });

  it('tags a judge run, links the judged output and offers nothing to compare or flag', () => {
    for (const designed of [false, true]) {
      const html = row(judgeRun, designed);
      expect(html).toContain('data-purpose="judge"');
      expect(html).toMatch(
        /<td class="run-list__prompt"><span class="run-list__kind">judge<\/span>.*tulip-bloom@v1/,
      );
      expect(html).toContain('href="#/outputs/01JUDGED">Judged output</a>');
      // The link spans the empty Mistake cell, so the row still fills the table's eight columns.
      expect(html).toMatch(/<td class="run-list__open" colSpan="2">/i);
      expect(html.match(/<td/g)).toHaveLength(7);
      expect(html).not.toContain('>Open</a>');
      expect(html).not.toContain('type="checkbox"');
      expect(html).not.toContain('Flag as entered by mistake');
    }
  });

  it('keeps the tag and the judged output on a failed judge run, next to its error', () => {
    const html = row(summary({ ...judgeRun, status: 'failed', error: 'no fenced json block' }));
    expect(html).toContain('<span class="run-list__kind">judge</span>');
    expect(html).toContain('failed: no fenced json block');
    expect(html).toContain('href="#/outputs/01JUDGED">Judged output</a>');
  });

  // A designed theme wraps the error and the time apart from the status word and the date; plain keeps the
  // bare text it always had, so it stays pixel-identical.
  it('puts the error and the time in spans of their own in a designed theme only', () => {
    const failed = summary({
      status: 'abandoned',
      error: 'No answer within the 30 min turn timeout.',
    });
    const designed = row(failed, true);
    expect(designed).toContain(
      'abandoned<span class="run-list__error">: No answer within the 30 min turn timeout.</span>',
    );
    expect(designed).toMatch(
      /<td class="run-list__time"><span>\d{4}-\d{2}-\d{2}<\/span> <span>\d{2}:\d{2}<\/span><\/td>/,
    );
    const plain = row(failed);
    expect(plain).toContain('abandoned: No answer within the 30 min turn timeout.</td>');
    expect(plain).not.toContain('run-list__error');
    expect(plain).toMatch(/<td class="run-list__time">\d{4}-\d{2}-\d{2} \d{2}:\d{2}<\/td>/);
  });
});
