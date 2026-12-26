// The server's half of a follow-up on a T3 host: claiming a `followup` job and
// turning what the runner collected into the answer the follow-up store keeps. The runner's half (put the parent
// back, send, poll, collect, archive) is runFollowUp in runner/src/client/loop.ts.
import { followUpJobPayloadSchema, type FollowUpJob } from '@artscii/shared/followups';
import type { CollectedOutput } from '@artscii/shared/launcher';
import type { JobQueue } from '../jobs/queue.ts';
import { tooLargeMessage } from '../outputs/config.ts';
import type { FollowUpAnswer } from './store.ts';

/** Takes the oldest queued follow-up of a host. A payload this version cannot read fails instead of running. */
export function claimFollowUp(
  queue: JobQueue,
  workerId: string,
  hostId: string,
): FollowUpJob | null {
  for (;;) {
    const claimed = queue.claim(workerId, { kinds: ['followup'], hostId });
    if (!claimed) return null;
    const parsed = followUpJobPayloadSchema.safeParse(claimed.payload);
    if (parsed.success) return { jobId: claimed.id, ...parsed.data };
    queue.fail(
      claimed.id,
      workerId,
      `The follow-up's payload does not match this version of ArtSCII (${parsed.error.issues[0]?.message ?? 'invalid'}). Send it again from the output page.`,
    );
  }
}

export function answerOf(collected: CollectedOutput, maxBytes: number): FollowUpAnswer {
  if (!collected.ok) {
    return { ok: false, status: 'failed', error: `${collected.error}: ${collected.detail}` };
  }
  const bytes = Buffer.byteLength(collected.html, 'utf8');
  if (bytes > maxBytes) {
    return { ok: false, status: 'failed', error: `too-large: ${tooLargeMessage(bytes, maxBytes)}` };
  }
  return {
    ok: true,
    html: collected.html,
    extraction: collected.extraction,
    warnings: collected.warnings,
  };
}
