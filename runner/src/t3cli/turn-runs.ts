// One turn can span several T3 runs. When the agent ends its run while a background task it started is still
// going (`t3_background_wait`, a background shell), T3 shows the thread `waiting` with no active run, and once the
// task ends it starts a run of its own on the thread to hand the agent the result. Run 01M90WSXQPZZVMBHADPF6Y8AA1 on
// 2026-12-04: run 1 ended waiting at 16:33:40, T3 started runs 2 and 3 itself, and run 3 wrote the finished piece.
//
// What tells such a run from one that someone's message started is `thread show`'s messages: a message sent in T3,
// by the runner or by the user, is listed as a `user` message carrying the run id it started; the runs T3 starts
// itself have no `user` message there (checked on that thread). T3's state DB also gives those runs a
// `workStartedAt` equal to the first run's `startedAt`, but the runner does not need the state DB to poll.
import type { T3Thread, T3ThreadShow } from './schemas.ts';

/**
 * T3 has no run active on the thread but will start one itself: the turn is not over. T3 decides this itself and
 * reports it as the status `waiting` (its `threadStatus`: a run in `waiting`, or a background task that holds the
 * turn's completion). A non-empty `pendingBackgroundTasks` alone does not count: T3 lists background commands and
 * monitors there that do not hold completion (a dev server the agent left running), and the turn is over then.
 */
export function waitsInT3(t: T3Thread): boolean {
  return t.status === 'waiting' || t.blockedOnThreadWait === true;
}

/**
 * The T3 runs of the turn that `own` started, in order: `own` first, then every run T3 started itself after it, up to
 * the first run that a `user` message started (someone else's turn). A run T3 reports as active or latest but that
 * has no message yet counts as the turn's own unless such a `user` message came first. When `own` has no message on
 * the thread at all, the order is unknown and only `[own]` is returned, so every later run looks like someone else's.
 */
export function turnRunIds(show: T3ThreadShow, own: string): string[] {
  const runs = [own];
  let seen = false;
  for (const m of show.messages) {
    const id = m.runId ?? null;
    if (!seen) {
      seen = id === own;
      continue;
    }
    if (id === own) continue;
    // A user message with no run id cannot be placed: take it as the start of someone else's turn too.
    if (m.role === 'user') return runs;
    if (id !== null && !runs.includes(id)) runs.push(id);
  }
  if (!seen) return runs;
  for (const id of [show.thread.latestRunId, show.thread.activeRunId]) {
    if (id && !runs.includes(id)) runs.push(id);
  }
  return runs;
}
