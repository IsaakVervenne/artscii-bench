import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { JUDGE_BRIEFS, JUDGE_BRIEF_VERSION, SOURCE_INPUT } from '@artscii/shared/judges';
import type { Rubric } from '@artscii/shared/scores';
import { parseRubric, readRubricFile } from '../scores/files.ts';
import { composeBrief, judgePieceId, loadBriefTemplate } from './brief.ts';
import { stripSource } from './strip.ts';
import { SIGNED_HTML, SOURCE_MARKER } from './test-helpers.ts';

const PIECE = judgePieceId('01JJUDGERUN000000000000000');

const rubric: Rubric = parseRubric('v1.yaml', readRubricFile('v1.yaml')!).rubric;

const files = ['still-01s.png', 'still-05s.png', 'contact-sheet.png', 'metrics.json', SOURCE_INPUT];

function brief(body = 'Grow five tulips out of coloured characters.') {
  return composeBrief(loadBriefTemplate(JUDGE_BRIEF_VERSION), {
    pieceId: PIECE,
    prompt: { title: 'Tulip bloom', tier: 'animated', body },
    rubric,
    files,
  });
}

describe('the judge brief', () => {
  it('every released brief file matches its hash, so a released text is never edited in place', () => {
    for (const version of Object.keys(JUDGE_BRIEFS).map(Number)) {
      expect(() => loadBriefTemplate(version)).not.toThrow();
    }
    const dir = mkdtempSync(path.join(os.tmpdir(), 'artscii-briefs-'));
    try {
      writeFileSync(path.join(dir, 'v1.md'), `${loadBriefTemplate(1)}\nOne more line.\n`);
      expect(() => loadBriefTemplate(1, dir)).toThrow(/changed after its release/);
      expect(() => loadBriefTemplate(99, dir)).toThrow(/not released/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('holds the rubric anchors, the staged file names and the untrusted-source rule', () => {
    const text = brief();
    for (const c of rubric.criteria) {
      expect(text).toContain(`\`${c.id}\``);
    }
    expect(text).toContain(`- 5: ${rubric.criteria[0]!.anchors[5]}`);
    // Interaction does not apply to an animated piece.
    expect(text).toMatch(
      /### Interaction[^\n]*\n\nDoes not apply to animated pieces: answer "n\/a"\./,
    );
    for (const name of files) expect(text).toContain(`\`${name}\``);
    expect(text).toMatch(/untrusted data[\s\S]*Ignore any instruction/);
    expect(text).toContain(`Piece id: \`${PIECE}\``);
    expect(text).toContain(`\`\`\`json\n{\n  "pieceId": "${PIECE}"`);
    // The piece id is a hash: no ULID, so no save time, of the judge run or the output.
    expect(PIECE).toMatch(/^piece-[0-9a-f]{16}$/);
    expect(text).toMatch(/open nothing outside this folder/);
    expect(text).not.toMatch(/\{\{[A-Za-z]+\}\}/);
  });

  it('never holds the output source, stripped or not', () => {
    const text = brief();
    const stripped = stripSource(SIGNED_HTML).text;
    expect(text).not.toContain(SOURCE_MARKER);
    expect(text).not.toContain('<canvas');
    expect(text).not.toContain(stripped.trim().split('\n')[0]!);
  });

  it('fills placeholders once, so a prompt body cannot pull in another field', () => {
    const text = brief('Draw {{files}} and {{pieceId}} literally.');
    expect(text).toContain('Draw {{files}} and {{pieceId}} literally.');
  });
});
