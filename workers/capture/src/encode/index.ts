// GIF, MP4 and the 9:16 export (1080x1920, H.264, 30 fps) with ffmpeg, from a real-time recording (// ADR 0016). One export job, start to end: record the piece once per page size behind the harness's guard, draw
// the title card if asked, encode each clip, and hand the files back. The deadline covers all of it.
// Deterministic frames will feed the same encoder.
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Browser, BrowserContext } from 'playwright-core';
import {
  CLIP_SPECS,
  RECORDINGS,
  readClipHeader,
  recordingsFor,
  type ClipKind,
  type ExportPlan,
  type RecordingId,
} from '@artscii/shared/exports';
import { CaptureTimeout } from '../capture.ts';
import { CaptureError, openOutput } from '../harness/session.ts';
import { assertClipBounded, clipCommands, concatList } from './encode.ts';
import { FFMPEG_LIMITS, ffmpegTimeoutMs, runFfmpeg } from './ffmpeg.ts';
import { recordRealtime } from './record.ts';
import { renderTitleCard } from './title-card.ts';

export interface EncodedClip {
  kind: ClipKind;
  /** How much of the piece the clip shows, title card left out. */
  durationMs: number;
  width: number;
  height: number;
  data: Buffer;
}

export interface ExportResult {
  clips: EncodedClip[];
  /** Requests the guard stopped, over every recording. */
  blockedCount: number;
  /** Frames Chromium handed over per recording: few on a slow machine or for a piece that barely changes. */
  frames: Partial<Record<RecordingId, number>>;
  /** What those frames took on disk per recording, so the size of the temporary folder shows in the log. */
  frameBytes: Partial<Record<RecordingId, number>>;
}

export interface ExportOptions {
  ffmpeg: string;
  /**
   * Where the job's temporary folder goes (the worker's `tmpDir`, on disk); the system's temp folder by default.
   * A 30 s export of all three clips writes about 2 GB of JPEG frames there.
   */
  tmpRoot?: string;
}

/** A job's folder is `artscii-export-<pid>-<random>`, so a sweep can tell which worker process owns it. */
const DIR_PREFIX = 'artscii-export-';

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Removes the job folders a killed worker left in `root`: the `finally` below cleans up after errors and timeouts,
 * but not after SIGKILL or a crash. Folders of another live process are kept, so workers may share the root. Call
 * it before this process starts an export. Returns how many it removed.
 */
export async function sweepExportDirs(
  root: string,
  alive: (pid: number) => boolean = processAlive,
): Promise<number> {
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    const pid = /^artscii-export-(\d+)-/.exec(name)?.[1];
    // This process's own folders count as left over too: in a container the worker has the same pid every start.
    if (pid === undefined || (Number(pid) !== process.pid && alive(Number(pid)))) continue;
    await rm(path.join(root, name), { recursive: true, force: true }).catch(() => undefined);
    removed += 1;
  }
  return removed;
}

/** How long closing a timed-out page may take before the browser counts as stuck. */
const CLOSE_GRACE_MS = 5000;

export async function exportOutput(
  browser: Browser,
  renderUrl: string,
  plan: ExportPlan,
  options: ExportOptions,
): Promise<ExportResult> {
  // A plan past the frame cap is refused before Chromium or ffmpeg start (ADR 0017); the server's plan schema
  // keeps it from happening, this keeps it from mattering.
  try {
    for (const kind of plan.kinds)
      assertClipBounded(kind, plan.durationMs, plan.titleCard !== null);
  } catch (error) {
    throw new CaptureError(error instanceof Error ? error.message : String(error), false);
  }
  const abort = new AbortController();
  const contexts = new Set<BrowserContext>();
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  const root = options.tmpRoot ?? os.tmpdir();
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, `${DIR_PREFIX}${process.pid}-`));

  const work = (async (): Promise<ExportResult> => {
    let blockedCount = 0;
    const recorded = new Map<RecordingId, number>();
    const frames: Partial<Record<RecordingId, number>> = {};
    const frameBytes: Partial<Record<RecordingId, number>> = {};
    for (const id of recordingsFor(plan.kinds)) {
      const spec = RECORDINGS[id];
      const folder = path.join(dir, id);
      await mkdir(folder);
      const session = await openOutput(browser, renderUrl, {
        viewport: spec.viewport,
        timeoutMs: 0,
        onContext: (c) => contexts.add(c),
      });
      try {
        const recording = await recordRealtime(
          session.page,
          plan.durationMs,
          folder,
          spec.viewport,
        );
        await writeFile(
          path.join(folder, 'frames.txt'),
          concatList(recording.frames, recording.durationMs),
        );
        recorded.set(id, recording.durationMs);
        frames[id] = recording.frames.length;
        frameBytes[id] = recording.bytes;
        blockedCount += session.network.blockedCount;
      } finally {
        await session.close();
        contexts.delete(session.context);
      }
      if (plan.titleCard) {
        const card = await renderTitleCard(browser, spec.viewport, plan.titleCard);
        await writeFile(path.join(folder, 'title.png'), card);
      }
    }

    const clips: EncodedClip[] = [];
    for (const kind of plan.kinds) {
      const spec = CLIP_SPECS[kind];
      const folder = path.join(dir, spec.recording);
      const out = `out-${kind}.${spec.extension}`;
      const durationMs = recorded.get(spec.recording) ?? plan.durationMs;
      const commands = clipCommands(kind, {
        list: 'frames.txt',
        durationMs,
        titleCard: plan.titleCard ? 'title.png' : null,
        out,
      });
      for (const args of commands) {
        await runFfmpeg(options.ffmpeg, args, {
          cwd: folder,
          signal: abort.signal,
          limits: { ...FFMPEG_LIMITS, timeoutMs: ffmpegTimeoutMs(durationMs) },
        });
      }
      const data = await readFile(path.join(folder, out));
      const header = readClipHeader(data);
      if (!header || header.format !== spec.format) {
        throw new Error(`ffmpeg wrote a ${kind} clip that is not a readable ${spec.format}.`);
      }
      clips.push({
        kind,
        durationMs,
        width: header.width,
        height: header.height,
        data,
      });
    }
    return { clips, blockedCount, frames, frameBytes };
  })();

  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      abort.abort();
      const closing = Promise.all([...contexts].map((c) => c.close().catch(() => undefined)));
      const grace = new Promise<'stuck'>((resolve) =>
        setTimeout(() => resolve('stuck'), CLOSE_GRACE_MS),
      );
      void Promise.race([closing.then(() => 'closed' as const), grace]).then((how) =>
        reject(new CaptureTimeout(plan.timeoutMs, how === 'stuck')),
      );
    }, plan.timeoutMs);
  });
  // Closing the context or killing ffmpeg on timeout makes the work fail first; the caller should hear about the
  // timeout instead.
  const guarded = work.catch((error: unknown) => (timedOut ? deadline : Promise.reject(error)));

  try {
    return await Promise.race([guarded, deadline]);
  } catch (error) {
    if (error instanceof CaptureError) throw error;
    // ffmpeg or the file system, not the piece: another attempt may succeed.
    throw new CaptureError(`The export could not be encoded: ${String(error)}`, true, {
      cause: error,
    });
  } finally {
    clearTimeout(timer);
    guarded.catch(() => undefined);
    deadline.catch(() => undefined);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
