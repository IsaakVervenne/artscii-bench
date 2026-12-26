// What a judge's last message must hold (ADR 0019): exactly one fenced `json` block with an
// object of the shape `judgeAnswerSchema` describes, every rubric criterion in it, a whole number from 1 to 5 where
// the criterion applies to the tier and `n/a` where it does not. Anything else fails the judge run with an error
// that says what was wrong, so a judge that drifted from the format never produces a score.
import type { Tier } from '@artscii/shared/prompts';
import { judgeAnswerSchema, type JudgeAnswer } from '@artscii/shared/judges';
import {
  checkCriteria,
  overallScore,
  type CriteriaValues,
  type Rubric,
} from '@artscii/shared/scores';

export type ParsedAnswer =
  | { ok: true; answer: JudgeAnswer; criteria: CriteriaValues; overall: number }
  | { ok: false; error: string };

/** ```json ... ``` (or a bare ``` fence); the closing fence must start a line. */
const FENCE = /^(`{3,})[ \t]*(json)?[ \t]*\r?\n([\s\S]*?)\r?\n\1[ \t]*$/gim;

/** The bodies of every fenced block in the reply: the `json` ones, or every block when none is marked `json`. */
function fencedBlocks(reply: string): string[] {
  const all: { lang: boolean; body: string }[] = [];
  for (const m of reply.matchAll(FENCE)) all.push({ lang: Boolean(m[2]), body: m[3] ?? '' });
  const json = all.filter((b) => b.lang);
  return (json.length > 0 ? json : all).map((b) => b.body);
}

function issuesText(issues: { path: PropertyKey[]; message: string }[]): string {
  return issues
    .slice(0, 5)
    .map((i) => `${i.path.map(String).join('.') || 'answer'}: ${i.message}`)
    .join('; ');
}

export function parseJudgeReply(
  reply: string,
  expect: { pieceId: string; rubric: Rubric; tier: Tier },
): ParsedAnswer {
  const blocks = fencedBlocks(reply);
  if (blocks.length === 0) {
    return {
      ok: false,
      error: 'The judge did not answer with a fenced json block, so there is no score to store.',
    };
  }
  if (blocks.length > 1) {
    return {
      ok: false,
      error: `The judge answered with ${blocks.length} fenced json blocks instead of one; ArtSCII does not pick one.`,
    };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(blocks[0]!);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `The judge's json block is not valid JSON (${why}).` };
  }
  const parsed = judgeAnswerSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      error: `The judge's answer does not match the answer schema: ${issuesText(parsed.error.issues)}.`,
    };
  }
  const answer = parsed.data;
  if (answer.pieceId !== expect.pieceId) {
    return {
      ok: false,
      error: `The judge scored piece "${answer.pieceId.slice(0, 80)}", not the one it was given.`,
    };
  }
  const criteria: CriteriaValues = Object.fromEntries(
    Object.entries(answer.criteria).map(([id, c]) => [id, c.score]),
  );
  const problems = checkCriteria(expect.rubric, expect.tier, criteria);
  const missing = expect.rubric.criteria.filter((c) => !(c.id in answer.criteria)).map((c) => c.id);
  if (missing.length > 0) problems.unshift(`Missing criteria: ${missing.join(', ')}.`);
  if (problems.length > 0) {
    return {
      ok: false,
      error: `The judge's answer does not fit rubric v${expect.rubric.version}: ${problems.slice(0, 5).join(' ')}`,
    };
  }
  const overall = overallScore(expect.rubric, expect.tier, criteria);
  if (overall === null) {
    return { ok: false, error: 'The judge gave no applicable criterion a number.' };
  }
  // Rubric order, so the stored JSON reads like the rubric, as human scores do.
  const ordered = Object.fromEntries(expect.rubric.criteria.map((c) => [c.id, criteria[c.id]!]));
  return { ok: true, answer, criteria: ordered, overall };
}
