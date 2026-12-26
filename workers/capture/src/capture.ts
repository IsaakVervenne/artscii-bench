// One capture job, start to end: open the output behind the guard, take the frames in real time, compose the
// thumbnail and the contact sheet. The deadline covers all of it.
import type { Browser, BrowserContext } from 'playwright-core';
import type { CaptureFileUpload, CapturePlan } from '@artscii/shared/captures';
import type { BlockedRequest } from './harness/guard.ts';
import { CaptureError, openOutput } from './harness/session.ts';
import { composeStills } from './stills/compose.ts';
import { captureFrames } from './stills/realtime.ts';

export interface CaptureResult {
  files: CaptureFileUpload[];
  blocked: BlockedRequest[];
  blockedCount: number;
}

/** How long closing a timed-out page may take before the caller should restart the browser. */
const CLOSE_GRACE_MS = 5000;

export class CaptureTimeout extends CaptureError {
  /** True when even closing the page hung; the browser should be thrown away. */
  readonly browserStuck: boolean;
  constructor(timeoutMs: number, browserStuck: boolean) {
    super(
      `The capture took longer than ${timeoutMs / 1000} s and was stopped. The piece may block its main ` +
        'thread (an endless loop), or this machine is too slow for real-time capture.',
      false,
    );
    this.name = 'CaptureTimeout';
    this.browserStuck = browserStuck;
  }
}

export async function captureOutput(
  browser: Browser,
  renderUrl: string,
  plan: CapturePlan,
): Promise<CaptureResult> {
  let context: BrowserContext | null = null;
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;

  const work = (async (): Promise<CaptureResult> => {
    const session = await openOutput(browser, renderUrl, {
      viewport: plan.viewport,
      timeoutMs: 0,
      onContext: (c) => {
        context = c;
      },
    });
    try {
      const times = [...plan.stillTimesMs, ...plan.sheetTimesMs, plan.thumbTimeMs];
      const frames = await captureFrames(session.page, session.loadedAt, times);
      // The page is done; close it before composing so it stops using the CPU.
      await session.close();
      const composed = await composeStills(browser, plan, frames);
      const last = Math.max(
        ...plan.sheetTimesMs.map((ms) => frames.find((f) => f.plannedMs === ms)!.atMs),
      );
      const thumbFrame = frames.find((f) => f.plannedMs === plan.thumbTimeMs)!;
      const files: CaptureFileUpload[] = [
        {
          kind: 'thumb',
          atMs: thumbFrame.atMs,
          plannedMs: plan.thumbTimeMs,
          pngBase64: composed.thumb.toString('base64'),
        },
        ...plan.stillTimesMs.map((ms): CaptureFileUpload => {
          const frame = frames.find((f) => f.plannedMs === ms)!;
          return {
            kind: 'still',
            atMs: frame.atMs,
            plannedMs: ms,
            pngBase64: frame.png.toString('base64'),
          };
        }),
        {
          kind: 'contact-sheet',
          atMs: last,
          plannedMs: last,
          pngBase64: composed.sheet.toString('base64'),
        },
      ];
      return {
        files,
        blocked: session.network.blocked,
        blockedCount: session.network.blockedCount,
      };
    } finally {
      await session.close();
    }
  })();

  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const closing = (context as BrowserContext | null)?.close() ?? Promise.resolve();
      const grace = new Promise<'stuck'>((resolve) =>
        setTimeout(() => resolve('stuck'), CLOSE_GRACE_MS),
      );
      void Promise.race([
        closing.then(
          () => 'closed' as const,
          () => 'closed' as const,
        ),
        grace,
      ]).then((how) => reject(new CaptureTimeout(plan.timeoutMs, how === 'stuck')));
    }, plan.timeoutMs);
  });

  // Closing the context on timeout makes the work fail with "target closed" before the deadline settles; the
  // caller should hear about the timeout instead.
  const guarded = work.catch((error: unknown) => (timedOut ? deadline : Promise.reject(error)));

  try {
    return await Promise.race([guarded, deadline]);
  } finally {
    clearTimeout(timer);
    // The losing promise must not end as an unhandled rejection.
    guarded.catch(() => undefined);
    deadline.catch(() => undefined);
  }
}
