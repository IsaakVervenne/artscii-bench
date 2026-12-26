// A judgeable output for the judge tests: a finished generate run on a manual target, its index.html under
// DATA_DIR, the stills and contact sheet of one capture job, and a few check results. Written straight to the
// tables, the way the manual adapter, the capture store and the check store leave them.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ulid } from 'ulid';
import type { ResolvedJudge } from '@artscii/shared/batches';
import type { Family } from '@artscii/shared/runs';
import type { Db } from '../db/database.ts';
import type { JobQueue } from '../jobs/queue.ts';
import { outputRelativePath } from '../outputs/storage.ts';
import { importPrompts } from '../prompts/import.ts';
import { recordHostHealth } from '../runner-api/store.ts';
import { findPromptVersion } from '../runs/prompt-version.ts';
import { importRubrics } from '../scores/import.ts';
import { pngHeader } from '../captures/test-helpers.ts';

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/** A line no brief may contain: the test looks for it in every composed brief. */
export const SOURCE_MARKER = 'tulipSourceMarker_7f3a';

export const SIGNED_HTML = `<!DOCTYPE html>
<html><head>
<meta name="generator" content="Claude Opus 5.5">
<title>Tulips</title>
<!-- Made by claude-opus-5-5 for ArtSCII -->
</head><body><canvas id="c"></canvas>
<script>
// ${SOURCE_MARKER}: draw five tulips
console.log('rendered by Gemini 4 Neon');
</script></body></html>
`;

/** The judge a panel member resolves to on host `studio`, as resolvePanel returns it. */
export function resolvedJudge(overrides: Partial<ResolvedJudge> = {}): ResolvedJudge {
  return {
    hostId: 'studio',
    accountLabel: 'Claude 2',
    providerInstanceId: 'claudeAgent_claude_3',
    harness: 'claudeAgent',
    model: 'claude-opus-5-5',
    family: 'claude',
    options: { effort: 'high' },
    ...overrides,
  };
}

export interface Judgeable {
  outputId: string;
  runId: string;
  stills: string[];
}

/** One finished manual run of tulip-bloom@v1 whose output has stills, a contact sheet and check results. */
export function seedJudgeable(
  db: Db,
  queue: JobQueue,
  dataDir: string,
  options: { html?: string; family?: Family; stills?: boolean; flagged?: boolean } = {},
): Judgeable {
  if (!findPromptVersion(db, 'tulip-bloom', 1)) importPrompts(db);
  if (!db.prepare('SELECT 1 FROM rubric').get()) importRubrics(db);
  const at = new Date().toISOString();
  recordHostHealth(db, {
    hostId: 'studio',
    ok: true,
    t3Version: null,
    checkedAt: at,
    problem: null,
  });
  const pv = findPromptVersion(db, 'tulip-bloom', 1)!;
  const family = options.family ?? 'claude';
  const targetId = ulid();
  db.prepare(
    `INSERT INTO target (id, host_id, model, family, label, created_at)
     VALUES (?, 'manual', ?, ?, ?, ?)`,
  ).run(targetId, `model under test ${targetId}`, family, 'manual target', at);
  const batchId = ulid();
  db.prepare(`INSERT INTO batch (id, created_at, settings_json) VALUES (?, ?, '{}')`).run(
    batchId,
    at,
  );
  const runId = ulid();
  db.prepare(
    `INSERT INTO run (id, batch_id, prompt_version_id, target_id, purpose, mode, web_allowed, subagents_allowed,
                      composed_sha256, status, created_at, flagged_at)
     VALUES (?, ?, ?, ?, 'generate', 'one-shot', 0, 0, ?, 'done', ?, ?)`,
  ).run(runId, batchId, pv.id, targetId, 'f'.repeat(64), at, options.flagged ? at : null);
  const turnId = ulid();
  db.prepare(
    `INSERT INTO turn (id, run_id, ordinal, kind, message_sha256, requested_at, status)
     VALUES (?, ?, 0, 'initial', ?, ?, 'done')`,
  ).run(turnId, runId, 'e'.repeat(64), at);
  const outputId = ulid();
  const html = options.html ?? SIGNED_HTML;
  const rel = outputRelativePath('tulip-bloom', 1, runId, outputId);
  const file = path.join(dataDir, ...rel.split('/'));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, html, 'utf8');
  db.prepare(
    `INSERT INTO output (id, run_id, turn_id, round, source, extraction, sha256, bytes, path, created_at)
     VALUES (?, ?, ?, 0, 'manual', 'manual', ?, ?, ?, ?)`,
  ).run(outputId, runId, turnId, sha256(html), Buffer.byteLength(html), rel, at);

  const stills: string[] = [];
  if (options.stills !== false) {
    const jobId = queue.enqueue('capture', { outputId });
    const dir = path.posix.join(path.posix.dirname(rel), 'captures', jobId);
    const files: [string, string, number][] = [
      ['still', 'still-01s.png', 1000],
      ['still', 'still-05s.png', 5000],
      ['contact-sheet', 'contact-sheet.png', 8000],
      ['thumb', 'thumb.png', 5000],
    ];
    for (const [kind, name, ms] of files) {
      // Each file differs, so its hash names it.
      const bytes = Buffer.concat([pngHeader(320, 180), Buffer.from(name)]);
      const relFile = `${dir}/${name}`;
      const full = path.join(dataDir, ...relFile.split('/'));
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, bytes);
      db.prepare(
        `INSERT INTO capture (id, output_id, job_id, kind, viewport, width, height, duration_ms, clock, path, bytes,
                              sha256, created_at)
         VALUES (?, ?, ?, ?, '1280x720', 320, 180, ?, 'realtime', ?, ?, ?, ?)`,
      ).run(ulid(), outputId, jobId, kind, ms, relFile, bytes.length, sha256(bytes), at);
      if (kind === 'still') stills.push(name);
    }
  }
  for (const [check, status, value] of [
    ['renders', 'pass', 41.5],
    ['fps', 'warn', 24],
  ] as const) {
    db.prepare(
      `INSERT INTO check_result (id, output_id, check_id, checker_version, status, value, measured_on, details_json,
                                 created_at)
       VALUES (?, ?, ?, 1, ?, ?, 'capture-host-7', '{}', ?)`,
    ).run(ulid(), outputId, check, status, value, at);
  }
  return { outputId, runId, stills };
}

/** A valid answer for rubric v1 on an animated piece, as one fenced json block in a reply. */
export function validReply(pieceId: string, extra = ''): string {
  const criteria = {
    fidelity: { score: 4, reason: 'Five tulips, all open.' },
    'glyph-craft': { score: 3, reason: 'A ramp on the petals.' },
    'visual-appeal': { score: 4, reason: 'Warm colours.' },
    motion: { score: 3, reason: 'Smooth but simple.' },
    interaction: { score: 'n/a', reason: 'Not interactive.' },
    conversion: { score: 'n/a', reason: 'No media input.' },
    technical: { score: 5, reason: 'No errors.' },
    originality: { score: 2, reason: 'Familiar.' },
  };
  return `I looked at the stills first.\n\n\`\`\`json\n${JSON.stringify(
    { pieceId, criteria, comment: 'A pleasant loop.' },
    null,
    2,
  )}\n\`\`\`\n${extra}`;
}
