// The fake launcher's judge: what a fake judge run answers, so the judge path (queue, stage, answer,
// score) can be tried in a browser without spending a limit. It works only from what a real judge gets: the brief
// it was sent and the files staged in its run folder. The piece id comes from the brief's answer example, never
// from the server, so a brief that lost it fails here as it would with a real judge.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { SCORE_MAX, SCORE_MIN } from '@artscii/shared/scores';
import type { JudgeAnswer } from '@artscii/shared/judges';
import { FAKE_HOST_PREFIX } from '@artscii/shared/runs';

/**
 * The fake host whose judges answer off the schema on purpose (a score above the rubric's maximum), so the failure
 * path of an invalid answer can be tried too. Judges on every other fake host answer with a valid score.
 */
export const FAKE_OFF_SCHEMA_JUDGE_HOST = `${FAKE_HOST_PREFIX}notebook`;

export const FAKE_JUDGE_REASON =
  "Fake judge: a canned score from the staged files' hash, not a model's reading.";
export const FAKE_JUDGE_COMMENT =
  'A canned answer from the fake launcher (ARTSCII_FAKE_LAUNCHER). Its judge run is flagged, so it never counts.';

/** Every fenced `json` block of a text, in order. */
const JSON_FENCE = /^```json[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/gm;

/**
 * The answer a fake judge gives, from the brief it was sent and the folder its inputs were staged in. Takes the
 * brief's answer example (the last fenced `json` block), keeps its piece id and its `n/a` criteria, and gives every
 * other criterion a score from the hash of the staged files, so two pieces get different scores and one piece always
 * the same. `offSchema` raises the first score past the maximum, which the server must refuse.
 */
export function fakeJudgeReply(brief: string, folder: string, offSchema: boolean): string {
  const blocks = [...brief.matchAll(JSON_FENCE)].map((m) => m[1]!);
  const example = blocks.at(-1);
  if (example === undefined) {
    throw new Error('The judge brief has no answer example, so the fake judge cannot answer.');
  }
  const answer = JSON.parse(example) as JudgeAnswer;

  // What the judge looked at: every staged file, by name and content, so the score depends on what staging wrote
  // and a file staging left unreadable fails the turn as it would stop a real judge.
  const files = readdirSync(folder)
    .filter((name) => !name.endsWith('.part'))
    .sort();
  const hash = createHash('sha256');
  for (const name of files)
    hash
      .update(name)
      .update('\0')
      .update(readFileSync(path.join(folder, name)));
  const digest = hash.digest();

  let first = true;
  const span = SCORE_MAX - SCORE_MIN + 1;
  const criteria = Object.fromEntries(
    Object.entries(answer.criteria).map(([id, c], i) => {
      if (typeof c.score !== 'number') return [id, c];
      const score =
        offSchema && first ? SCORE_MAX + 1 : SCORE_MIN + (digest[i % digest.length]! % span);
      first = false;
      return [id, { score, reason: FAKE_JUDGE_REASON }];
    }),
  );
  const body: JudgeAnswer = { pieceId: answer.pieceId, criteria, comment: FAKE_JUDGE_COMMENT };
  const intro = offSchema
    ? `Fake judge on ${FAKE_OFF_SCHEMA_JUDGE_HOST}: this answer is off the schema on purpose.`
    : `Fake judge: looked at ${files.length} staged files.`;
  return `${intro}\n\n\`\`\`json\n${JSON.stringify(body, null, 2)}\n\`\`\`\n`;
}
