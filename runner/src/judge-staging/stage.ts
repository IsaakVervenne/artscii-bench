// Staging a judge run's inputs (ADR 0019): before the judge's thread
// starts, the runner downloads every input the job names through that job's signed URLs and writes it into the run
// folder, the project root the judge works in. The brief names these files; the source is one of them, as
// `source.untrusted.txt`, and is never pasted into the message (AGENTS.md forbidden pattern).
import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { isJudgeInputName, type JudgeJob } from '@artscii/shared/judges';
import type { RunnerServer } from '../client/server.ts';
import { runFolder, type RunnerRoot } from '../t3cli/runner-root.ts';

const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

/** A staging problem that a retry cannot fix: the job named a file the server no longer has, or it changed. */
export class JudgeStagingError extends Error {
  /** Read by drive.ts: the job fails at once instead of spending two more claims. */
  readonly permanent = true;
  constructor(message: string) {
    super(message);
    this.name = 'JudgeStagingError';
  }
}

/** HTTP answers that mean the input is not coming back: refused, unknown or gone. A 5xx or no answer is retried. */
const PERMANENT_STATUSES = new Set([400, 403, 404, 410]);

function statusOf(err: unknown): number | null {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : null;
}

/**
 * Downloads and writes each input, skipping a file that is already there with the right hash (a re-claimed job).
 * Every file is checked against the SHA-256 the job names before it is written, and written through a temporary
 * name, so the judge never reads half a file. Returns the folder.
 */
export async function stageJudgeInputs(
  server: Pick<RunnerServer, 'fetchJudgeInput'>,
  root: RunnerRoot,
  job: JudgeJob,
): Promise<string> {
  const folder = runFolder(root, job.runId);
  mkdirSync(folder, { recursive: true });
  for (const input of job.inputs) {
    // The name becomes a file name in the run folder; the server fixes it, and the runner checks it again.
    if (!isJudgeInputName(input.name) || path.basename(input.name) !== input.name) {
      throw new JudgeStagingError(
        `The judge job names an input "${input.name}" the runner does not stage.`,
      );
    }
    const target = path.join(folder, input.name);
    try {
      if (sha256(readFileSync(target)) === input.sha256) continue;
    } catch {
      // Not staged yet.
    }
    let bytes: Uint8Array;
    try {
      bytes = await server.fetchJudgeInput(job.jobId, input);
    } catch (err) {
      const status = statusOf(err);
      if (status !== null && PERMANENT_STATUSES.has(status)) {
        const why = err instanceof Error ? err.message : String(err);
        throw new JudgeStagingError(
          `The server refused judge input ${input.name} (${status}: ${why}).`,
        );
      }
      throw err;
    }
    if (bytes.byteLength !== input.bytes || sha256(bytes) !== input.sha256) {
      throw new JudgeStagingError(
        `Judge input ${input.name} arrived with another size or hash than the job names; queue the judge run again.`,
      );
    }
    const tmp = `${target}.part`;
    writeFileSync(tmp, bytes);
    renameSync(tmp, target);
  }
  return folder;
}
