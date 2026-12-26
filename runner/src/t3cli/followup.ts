// A follow-up on a run's thread: put the parent `index.html` back in the run
// folder, then send the message with `t3 thread send <id> - --json`; the adapter's `followUp` unarchives the
// thread first. Polling and collection are the same as for a first turn (steps 5 and 6).
//
// A follow-up never starts a thread and never sends twice. A re-claimed job whose turn the runner already
// recorded resumes that turn instead of sending again, which is why the server reserves the turn number when it
// queues the follow-up and never hands the same number to two jobs.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { RunHandle } from '@artscii/shared/launcher';
import type { T3CliAdapter } from './adapter.ts';
import { readRunState } from './run-state.ts';
import { runFolder, stateFile } from './runner-root.ts';

/** The file the parent goes back to. Agentic runs answer in it; one-shot threads can read it too. */
export const STAGED_PARENT_FILE = 'index.html';

export interface FollowUpTurn {
  runId: string;
  threadId: string;
  ordinal: number;
  /** The composed text, the user's words and the footer (`composeFollowUp`). */
  message: string;
  /** The parent output, byte for byte as ArtSCII stored it, and its SHA-256 from the `output` row. */
  parentHtml: string;
  parentSha256: string;
}

/** A follow-up that cannot go out the same way on any claim; the job fails at once instead of three times. */
export class FollowUpRefusedError extends Error {
  readonly permanent = true;
  constructor(message: string) {
    super(message);
    this.name = 'FollowUpRefusedError';
  }
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * Writes the parent into the run folder as `index.html`, over whatever the agent left there. The run folder
 * belongs to the agent; ArtSCII's copy of every output stays in DATA_DIR, written once with `wx`.
 */
export function stageParent(adapter: T3CliAdapter, runId: string, html: string): string {
  const folder = runFolder(adapter.root, runId);
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, STAGED_PARENT_FILE);
  writeFileSync(file, html, 'utf8');
  return file;
}

/**
 * Sends the follow-up, or resumes it when this runner already sent it. Throws `FollowUpRefusedError` when the
 * runner's record does not fit the job (another thread, a later turn), and a plain error when T3 is busy or
 * not answering, so the job is tried again later.
 */
export async function sendFollowUp(adapter: T3CliAdapter, turn: FollowUpTurn): Promise<RunHandle> {
  const state = readRunState(stateFile(adapter.root, turn.runId));
  if (!state?.threadId) {
    throw new FollowUpRefusedError(
      `The runner on ${adapter.hostId} has no record of run ${turn.runId}'s thread, so it cannot continue it. ` +
        'Start a new run instead.',
    );
  }
  if (state.threadId !== turn.threadId) {
    throw new FollowUpRefusedError(
      `Run ${turn.runId} has thread ${state.threadId} on the runner but ${turn.threadId} in ArtSCII; look at ` +
        'both threads in T3 before sending a follow-up.',
    );
  }

  const handle = (ordinal: number, t3RunId: string | null, requestedAt: string): RunHandle => ({
    hostId: adapter.hostId,
    runId: turn.runId,
    threadId: state.threadId,
    threadLink: state.threadLink,
    turn: { ordinal, t3RunId, requestedAt },
  });

  // Sent on an earlier claim: resume polling that turn.
  const sent = state.turns.find((t) => t.ordinal === turn.ordinal);
  if (sent) return handle(sent.ordinal, sent.t3RunId, sent.requestedAt);

  const last = state.turns.at(-1);
  if (!last) {
    throw new FollowUpRefusedError(
      `The runner has no turn of run ${turn.runId} on record; queue the follow-up again once the first turn ended.`,
    );
  }
  if (last.ordinal > turn.ordinal) {
    throw new FollowUpRefusedError(
      `Run ${turn.runId} is at turn ${last.ordinal} on the runner, past this follow-up's turn ${turn.ordinal}; ` +
        'queue the follow-up again from the latest output.',
    );
  }

  const show = await adapter.cli.showThread(turn.threadId);
  // Sent on an earlier claim that never saved its record: `t3 thread send` timed out after T3 took the message,
  // or the process died in between. T3's latest turn is then one the runner does not know, asked with this very
  // message. Adopt it instead of sending again, and before staging, which would overwrite the agent's answer.
  const latest = show.thread.latestRunId;
  if (latest !== null && !state.turns.some((t) => t.t3RunId === latest)) {
    const asked = show.messages.findLast((m) => m.role === 'user' && m.runId === latest);
    if (asked?.text?.trim() === turn.message.trim()) {
      const t = adapter.adoptFollowUp(turn.runId, turn.ordinal, latest, turn.parentSha256);
      return handle(t.ordinal, t.t3RunId, t.requestedAt);
    }
  }

  // A turn still running in the thread (the user typing in T3, or a turn the runner gave up on) would take the
  // message as a queued one; wait for it to end instead.
  if (show.thread.activeRunId !== null) {
    throw new Error(
      `Thread ${turn.threadId} is still running a turn; the follow-up waits until it ends.`,
    );
  }

  if (sha256(turn.parentHtml) !== turn.parentSha256) {
    throw new FollowUpRefusedError(
      `The parent output's file no longer matches its SHA-256 ${turn.parentSha256.slice(0, 12)}…; ` +
        'ArtSCII does not stage a changed file.',
    );
  }
  stageParent(adapter, turn.runId, turn.parentHtml);

  const t = await adapter.followUp(
    handle(last.ordinal, last.t3RunId, last.requestedAt),
    turn.message,
    turn.ordinal,
  );
  return handle(t.ordinal, t.t3RunId, t.requestedAt);
}
