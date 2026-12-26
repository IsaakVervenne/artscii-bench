// Scripted pointer input for the interactive tier (`interaction`). Playwright's mouse sends
// Chromium's own input events over the DevTools protocol: the page sees trusted pointer and mouse events, the way
// a person's would, and gets no handle back to the worker. The path is fixed, so two runs of one piece get the
// same input.
import type { Page } from 'playwright-core';

export interface Point {
  x: number;
  y: number;
}

/** One move event per frame at 60 Hz. */
export const MOVE_INTERVAL_MS = 16;

/**
 * Point `i` of segment `segment` on the pointer's path: a Lissajous curve through the middle 80 % of the
 * viewport, so every segment sweeps a different part of it and none rests on an edge.
 */
export function pathPoint(
  viewport: { width: number; height: number },
  segment: number,
  i: number,
  count: number,
): Point {
  const s = segment + i / Math.max(1, count - 1);
  return {
    x: Math.round(viewport.width * (0.5 + 0.38 * Math.sin(2 * Math.PI * 0.37 * s + 0.6))),
    y: Math.round(viewport.height * (0.5 + 0.36 * Math.sin(2 * Math.PI * 0.53 * s))),
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface SegmentReport {
  moves: number;
  clicked: Point | null;
}

/**
 * Moves the pointer along segment `segment` of the path until `endAt` (a `performance.now()` time), one move per
 * frame, then clicks where it stopped. The pointer stays there, so the next still shows what the piece does with
 * it. Returns early when there is no time left for a move; a click always comes last.
 */
export async function driveSegment(
  page: Page,
  viewport: { width: number; height: number },
  segment: number,
  endAt: number,
): Promise<SegmentReport> {
  const budget = endAt - performance.now();
  // Leave one interval for the click.
  const count = Math.max(2, Math.floor(budget / MOVE_INTERVAL_MS) - 1);
  let last: Point | null = null;
  let moves = 0;
  for (let i = 0; i < count && performance.now() + MOVE_INTERVAL_MS < endAt; i++) {
    const p = pathPoint(viewport, segment, i, count);
    const started = performance.now();
    await page.mouse.move(p.x, p.y);
    last = p;
    moves += 1;
    await sleep(Math.max(0, MOVE_INTERVAL_MS - (performance.now() - started)));
  }
  if (!last) return { moves, clicked: null };
  await page.mouse.down();
  await page.mouse.up();
  return { moves, clicked: last };
}
