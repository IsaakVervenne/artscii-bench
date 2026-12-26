// Real-time recording: the piece runs on the wall clock while Chromium's screencast hands over every
// frame it composites. Each frame keeps the compositor's own time, so a frame that stays on screen for 200 ms
// lasts 200 ms in the clip, and a slow machine gives fewer frames rather than a faster piece. The fake clock of
// A deterministic clock with one screenshot per frame would replace this.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { CaptureError } from '../harness/session.ts';

export interface RecordedFrame {
  /** File name inside the recording's folder. */
  name: string;
  /** Milliseconds after the first frame. */
  atMs: number;
}

export interface Recording {
  frames: RecordedFrame[];
  /** The clip's length: the planned duration from the first frame on. */
  durationMs: number;
  /** What the frames take on disk, every frame Chromium sent included. */
  bytes: number;
}

interface ScreencastFrame {
  data: string;
  sessionId: number;
  metadata: { timestamp?: number };
}

/** A piece that shows nothing for this long after its load event is not recorded. */
const FIRST_FRAME_MS = 5000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Records `durationMs` of the open page into JPEG files in `dir` (named f000000.jpg, ...). Chromium only sends a
 * frame when the page changed, so a still piece gives a few frames with long durations.
 */
export async function recordRealtime(
  page: Page,
  durationMs: number,
  dir: string,
  frame: { width: number; height: number },
): Promise<Recording> {
  const cdp = await page.context().newCDPSession(page);
  const frames: { name: string; at: number }[] = [];
  const writes: Promise<void>[] = [];
  let stopped = false;
  let bytes = 0;

  cdp.on('Page.screencastFrame', (event: ScreencastFrame) => {
    // Acknowledge first: Chromium sends the next frame only after this.
    cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => undefined);
    if (stopped) return;
    const at =
      typeof event.metadata.timestamp === 'number' ? event.metadata.timestamp * 1000 : Date.now();
    const name = `f${String(frames.length).padStart(6, '0')}.jpg`;
    frames.push({ name, at });
    const data = Buffer.from(event.data, 'base64');
    bytes += data.length;
    writes.push(writeFile(path.join(dir, name), data));
  });

  const startedAt = Date.now();
  await cdp.send('Page.startScreencast', {
    format: 'jpeg',
    quality: 92,
    maxWidth: frame.width,
    maxHeight: frame.height,
    everyNthFrame: 1,
  });
  try {
    while (frames.length === 0) {
      if (Date.now() - startedAt > FIRST_FRAME_MS) {
        throw new CaptureError(
          `The piece painted no frame within ${FIRST_FRAME_MS / 1000} s of loading, so there is nothing to record.`,
          false,
        );
      }
      await sleep(20);
    }
    const end = frames[0]!.at + durationMs;
    while (Date.now() < end) await sleep(Math.min(100, Math.max(1, end - Date.now())));
  } finally {
    stopped = true;
    await cdp.send('Page.stopScreencast').catch(() => undefined);
    await cdp.detach().catch(() => undefined);
  }
  await Promise.all(writes);

  const first = frames[0]!.at;
  return {
    frames: frames
      .map((f) => ({ name: f.name, atMs: f.at - first }))
      .filter((f) => f.atMs >= 0 && f.atMs < durationMs),
    durationMs,
    bytes,
  };
}
