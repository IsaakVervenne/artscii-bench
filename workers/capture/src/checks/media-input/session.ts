// The run that feeds a sample for `media-input`: a still at the plan's first still time, then the sample through
// the page's file input (input/file-input.ts), then stills at the same distances from the feed as the plan's other
// stills are from its first. When the input's `accept` leaves the kind open and the image did not show, the video
// follows in the same page.
import { MEDIA_WARN_BELOW, type CheckPlan } from '@artscii/shared/checks';
import type { CDPSession } from 'playwright-core';
import { CaptureError } from '../../harness/session.ts';
import { feedSample, findFileInputs } from '../../input/file-input.ts';
import { samplePath, samplesFor } from '../../input/samples.ts';
import { clip, type MediaAttempt, type MediaEvidence, type Missing } from '../evidence.ts';
import { stillAt, stillNow, until, type OpenInputRun } from '../input-run.ts';
import { sampleCorrelation } from './correlate.ts';

const message = (error: unknown) => clip(error instanceof Error ? error.message : String(error));

export async function collectMedia(
  open: OpenInputRun,
  plan: CheckPlan,
): Promise<MediaEvidence | Missing> {
  try {
    // A missing sample is the worker's fault, not the piece's: warn, before spending a run on it.
    samplePath('image');
    samplePath('video');
  } catch (error) {
    return { missing: message(error) };
  }
  let run;
  try {
    run = await open();
  } catch (error) {
    if (error instanceof CaptureError) return { missing: message(error) };
    throw error;
  }
  try {
    const [first, ...rest] = plan.stillTimesMs;
    const before = await stillAt(run, first!);
    let cdp: CDPSession;
    let inputs;
    try {
      cdp = await run.context.newCDPSession(run.page);
      inputs = await findFileInputs(cdp);
    } catch (error) {
      return { missing: `the file inputs could not be read: ${message(error)}` };
    }
    const accept = inputs[0]?.accept ?? null;
    const attempts: MediaAttempt[] = [];
    if (inputs.length > 0) {
      for (const sample of samplesFor(accept)) {
        const feedAt = performance.now();
        const feedAtMs = Math.round(feedAt - run.loadedAt);
        try {
          // Look again: the piece may have replaced its input since the last feed.
          const input = (await findFileInputs(cdp))[0];
          if (!input) throw new Error('the page removed its file input before the sample was set');
          run.inputSent();
          await feedSample(cdp, input, sample);
        } catch (error) {
          attempts.push({ sample, feedAtMs, stills: [], error: message(error) });
          continue;
        }
        const stills = [];
        for (const at of rest) {
          await until(feedAt + at - first!);
          stills.push(await stillNow(run, at));
        }
        attempts.push({ sample, feedAtMs, stills });
        if (stills.some((s) => sampleCorrelation(s.image, sample).r >= MEDIA_WARN_BELOW)) break;
      }
    }
    return {
      before,
      fileInputs: inputs.length,
      accept,
      attempts,
      exceptions: run.exceptions(),
    };
  } finally {
    await run.close();
  }
}
