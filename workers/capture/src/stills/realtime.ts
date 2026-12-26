import type { Page } from 'playwright-core';

/** One screenshot of the running piece. */
export interface Frame {
  /** The time it was planned for, in ms after the load event. */
  plannedMs: number;
  /** When the screenshot actually started, in ms after the load event. Late on a busy machine, never early. */
  atMs: number;
  png: Buffer;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Real-time capture: the piece runs on the wall clock and the worker takes a screenshot at
 * each planned time. A screenshot that takes long pushes the next one late; `atMs` records what happened, so a
 * still at "5 s" that was taken at 5.4 s says so. Deterministic frames come with the fake clock.
 */
export async function captureFrames(
  page: Page,
  loadedAt: number,
  timesMs: readonly number[],
): Promise<Frame[]> {
  const frames: Frame[] = [];
  for (const plannedMs of [...new Set(timesMs)].sort((a, b) => a - b)) {
    // setTimeout can fire a millisecond early against performance.now(); a still is never taken early.
    const due = loadedAt + plannedMs;
    while (performance.now() < due) await sleep(Math.max(1, due - performance.now()));
    const atMs = Math.floor(performance.now() - loadedAt);
    const png = await page.screenshot({ type: 'png', caret: 'hide', animations: 'allow' });
    frames.push({ plannedMs, atMs, png });
  }
  return frames;
}
