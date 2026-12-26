import { describe, expect, it } from 'vitest';
import type { Rubric } from '@artscii/shared/scores';
import { parseRubric, readRubricFile } from '../scores/files.ts';
import { parseJudgeReply } from './answer.ts';
import { validReply } from './test-helpers.ts';

const rubric: Rubric = parseRubric('v1.yaml', readRubricFile('v1.yaml')!).rubric;
const PIECE = 'piece-0123456789abcdef';
const expect1 = { pieceId: PIECE, rubric, tier: 'animated' as const };

function answerWith(change: (a: Record<string, unknown>) => void): string {
  const block = /```json\n([\s\S]*?)\n```/.exec(validReply(PIECE))![1]!;
  const answer = JSON.parse(block) as Record<string, unknown>;
  change(answer);
  return `\`\`\`json\n${JSON.stringify(answer)}\n\`\`\``;
}

describe('a judge reply', () => {
  it('with one valid fenced json block gives the criteria in rubric order and the overall score', () => {
    const parsed = parseJudgeReply(validReply(PIECE), expect1);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(Object.keys(parsed.criteria)).toEqual(rubric.criteria.map((c) => c.id));
    expect(parsed.criteria.interaction).toBe('n/a');
    expect(parsed.overall).toBeGreaterThan(0);
    expect(parsed.overall).toBeLessThan(100);
    expect(parsed.answer.comment).toBe('A pleasant loop.');
  });

  it.each([
    ['no block', 'Four out of five, nice tulips.', /did not answer with a fenced json block/],
    ['two blocks', validReply(PIECE, validReply(PIECE)), /2 fenced json blocks/],
    ['broken JSON', '```json\n{"pieceId": \n```', /not valid JSON/],
    [
      'an extra field',
      answerWith((a) => {
        a.verdict = 'great';
      }),
      /does not match the answer schema/,
    ],
    [
      'a score out of range',
      answerWith((a) => {
        (a.criteria as Record<string, { score: unknown }>).fidelity!.score = 7;
      }),
      /does not match the answer schema/,
    ],
    [
      'a missing reason',
      answerWith((a) => {
        (a.criteria as Record<string, { reason?: unknown }>).motion!.reason = '';
      }),
      /does not match the answer schema/,
    ],
    [
      'a missing criterion',
      answerWith((a) => {
        delete (a.criteria as Record<string, unknown>).technical;
      }),
      /Missing criteria: technical/,
    ],
    [
      'n/a where the criterion applies',
      answerWith((a) => {
        (a.criteria as Record<string, { score: unknown }>).motion!.score = 'n/a';
      }),
      /Motion applies to animated pieces/,
    ],
    [
      'a number where the criterion does not apply',
      answerWith((a) => {
        (a.criteria as Record<string, { score: unknown }>).interaction!.score = 4;
      }),
      /Interaction does not apply/,
    ],
    [
      'another piece id',
      answerWith((a) => {
        a.pieceId = 'piece-fedcba9876543210';
      }),
      /scored piece "piece-fedcba/,
    ],
  ])('fails with %s', (_name, reply, error) => {
    const parsed = parseJudgeReply(reply, expect1);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toMatch(error);
  });
});
