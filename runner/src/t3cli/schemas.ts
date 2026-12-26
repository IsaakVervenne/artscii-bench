// The JSON the nightly `t3` CLI prints, as far as the runner reads it. Loose objects: T3 adds fields between
// nightlies, and only a missing or retyped field the runner uses should fail. contract.test.ts parses the CLI
// recordings in runner/test/fixtures/ with these, so a changed CLI fails a test instead of a run.
import { z } from 'zod';

/** `thread show --json` → `thread`. */
export const threadSchema = z.looseObject({
  threadId: z.string().min(1),
  projectId: z.string().min(1),
  title: z.string(),
  link: z.string().nullable().optional(),
  status: z.string(),
  /**
   * Null once the run has ended; the done signal (ADR 0001), unless T3 waits on a background task and will start
   * another run of the turn itself (./turn-runs.ts). `settled` stays false and is ignored.
   */
  activeRunId: z.string().nullable(),
  latestRunId: z.string().nullable(),
  providerInstanceId: z.string(),
  model: z.string(),
  pendingRequestCount: z.number().int().min(0),
  archived: z.boolean(),
  runCount: z.number().int().min(0),
  /**
   * Background tasks the agent left running when its run ended (`t3_background_wait`, a background shell).
   * With no active run and such a task, T3 shows the thread `waiting` and starts a run of its own once the task
   * ends. Newer than the recordings: optional, and a changed type reads as absent rather than failing a poll.
   * Not read on its own: T3 also lists tasks here that do not hold the turn open; `status` says which do (turn-runs.ts).
   */
  pendingBackgroundTasks: z.array(z.unknown()).optional().catch(undefined),
  /** The thread waits on another thread (`t3_thread_wait`); like a background task, the turn goes on. */
  blockedOnThreadWait: z.boolean().optional().catch(undefined),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type T3Thread = z.infer<typeof threadSchema>;

export const messageSchema = z.looseObject({
  role: z.string(),
  runId: z.string().nullable().optional(),
  text: z.string().nullable().optional(),
});
export type T3Message = z.infer<typeof messageSchema>;

export const threadShowSchema = z.looseObject({
  thread: threadSchema,
  messages: z.array(messageSchema),
  error: z.unknown(),
});
export type T3ThreadShow = z.infer<typeof threadShowSchema>;

/**
 * `thread list --json`: a bare array without messages, `activeRunId` or `archived`. Archived threads are left
 * out entirely (checked 2026-11-27), so a title search never finds an archived thread.
 */
export const threadListSchema = z.array(
  z.looseObject({
    threadId: z.string().min(1),
    projectId: z.string().min(1),
    title: z.string(),
    link: z.string().nullable().optional(),
    status: z.string(),
    createdAt: z.string(),
  }),
);
export type T3ThreadListEntry = z.infer<typeof threadListSchema>[number];

/** `thread start --json` without `--wait`: back within a second. */
export const threadStartSchema = z.looseObject({
  threadId: z.string().min(1),
  projectId: z.string().min(1),
  runId: z.string().min(1),
});

/** `thread send --json`; with `--wait` it also carries `status`, `reply` and `error`, which the runner does not use. */
export const threadSendSchema = z.looseObject({
  threadId: z.string().min(1),
  runId: z.string().min(1),
});
