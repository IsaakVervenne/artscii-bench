// A queued T3 run with its batch, target and job, as the launch dialog makes one, for the runner API's tests.
import { ulid } from 'ulid';
import type { TargetCapability } from '@artscii/shared/launcher';
import type { Db } from '../db/database.ts';
import type { JobQueue } from '../jobs/queue.ts';
import { importPrompts } from '../prompts/import.ts';
import { findPromptVersion } from '../runs/prompt-version.ts';
import { seedTargets } from './store.ts';

export const DOC = '<!DOCTYPE html>\n<html><body>tulip</body></html>\n';

export function capability(hostId: string): TargetCapability {
  return {
    hostId,
    providerInstanceId: 'claudeAgent_claude_3',
    harness: 'claudeAgent',
    authKind: 'subscription',
    accountKey: 'a'.repeat(64),
    label: 'Claude-3',
    models: [{ slug: 'claude-haiku-5-5', family: 'claude', isDefault: true }],
    refusedModels: [],
    options: [],
  };
}

export function queuedRun(
  db: Db,
  queue: JobQueue,
  hostId: string,
  mode: 'agentic' | 'one-shot' = 'agentic',
): { runId: string; jobId: string } {
  if (!findPromptVersion(db, 'tulip-bloom', 1)) importPrompts(db);
  seedTargets(db, hostId, [capability(hostId)]);
  const target = db
    .prepare<[string], { id: string }>(
      `SELECT id FROM target WHERE host_id = ? AND provider_instance_id = 'claudeAgent_claude_3'`,
    )
    .get(hostId)!;
  const pv = findPromptVersion(db, 'tulip-bloom', 1)!;
  const runId = ulid();
  const batchId = ulid();
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO batch (id, created_at, settings_json) VALUES (?, ?, '{}')`).run(
    batchId,
    at,
  );
  db.prepare(
    `INSERT INTO run (id, batch_id, prompt_version_id, target_id, purpose, mode, web_allowed, subagents_allowed,
                      composed_sha256, status, created_at)
     VALUES (?, ?, ?, ?, 'generate', ?, 0, 0, ?, 'queued', ?)`,
  ).run(runId, batchId, pv.id, target.id, mode, 'f'.repeat(64), at);
  const jobId = queue.enqueueRun({
    runId,
    hostId,
    prompt: { slug: 'tulip-bloom', version: 1 },
    mode,
    message: 'Make a tulip.',
    target: {
      providerInstanceId: 'claudeAgent_claude_3',
      model: 'claude-haiku-5-5',
      options: { effort: 'low' },
    },
    threadId: null,
    threadLink: null,
  });
  return { runId, jobId };
}
