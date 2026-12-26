// Captures (ADR 0011): the capture worker claims a `capture` job, loads the
// output from a signed render URL with every other request blocked, and uploads a thumbnail, stills and a
// contact sheet. The server owns the files and the `capture` rows; the worker holds no database, no DATA_DIR
// and no render key.
import { z } from 'zod';

/** The job kind in the `job` table. */
export const CAPTURE_JOB_KIND = 'capture';

/**
 * `thumb`, `still` and `contact-sheet` come from a capture job. The column has no CHECK, so an export job can add its clips
 * without rebuilding the table.
 */
export const CAPTURE_KINDS = ['thumb', 'still', 'contact-sheet'] as const;
export type CaptureKind = (typeof CAPTURE_KINDS)[number];

/** `realtime`: the piece ran on the wall clock while the worker took screenshots. `fake` is for a deterministic clock, not built yet. */
export const CAPTURE_CLOCKS = ['realtime', 'fake'] as const;
export type CaptureClock = (typeof CAPTURE_CLOCKS)[number];

const ms = z.int().min(0).max(120_000);

/**
 * What the worker captures, sent by the server with each claim so the worker never decides it alone. Times are
 * milliseconds after the page's load event.
 */
export const capturePlanSchema = z.strictObject({
  viewport: z.strictObject({ width: z.int().min(64).max(4096), height: z.int().min(64).max(4096) }),
  /** Full-size stills. Whole seconds, because the file name carries them (`still-05s.png`). */
  stillTimesMs: z.array(ms.multipleOf(1000).min(1000)).min(1).max(10),
  /** The frames of the contact sheet, left to right, top to bottom. */
  sheetTimesMs: z.array(ms).min(1).max(24),
  sheetColumns: z.int().min(1).max(8),
  /** The tile size on the contact sheet, and the thumbnail's size. */
  tile: z.strictObject({ width: z.int().min(16).max(1024), height: z.int().min(16).max(1024) }),
  /** The thumbnail is the frame taken at this time, scaled down to `tile`. */
  thumbTimeMs: ms,
  /** The whole job, browser start to the last screenshot; past it the worker closes the page and fails the job. */
  timeoutMs: z.int().min(1000).max(300_000),
});
export type CapturePlan = z.infer<typeof capturePlanSchema>;

/**
 * What a `capture` job carries: one output and the plan it was queued with, so a later change of the plan never
 * rewrites what an old job asked for.
 */
export const captureJobPayloadSchema = z.strictObject({
  outputId: z.string().min(1),
  plan: capturePlanSchema,
});
export type CaptureJobPayload = z.infer<typeof captureJobPayloadSchema>;

/**
 * The default plan: 1280x720 (the viewport of the `fps` check), stills at 1 s and 5 s, and a
 * sheet of one frame per second for 8 s.
 */
export const REALTIME_CAPTURE_PLAN: CapturePlan = {
  viewport: { width: 1280, height: 720 },
  stillTimesMs: [1000, 5000],
  sheetTimesMs: [1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000],
  sheetColumns: 4,
  tile: { width: 320, height: 180 },
  thumbTimeMs: 5000,
  timeoutMs: 45_000,
};

/** The folder of one capture job: `<output folder>/captures/<job-id>/` (ADR 0011). */
export const CAPTURES_DIR = 'captures';

/** File names are fixed by the server from the kind and time; a worker never names a file. */
export function captureFileName(kind: CaptureKind, atMs: number): string {
  if (kind === 'thumb') return 'thumb.png';
  if (kind === 'contact-sheet') return 'contact-sheet.png';
  return `still-${String(Math.round(atMs / 1000)).padStart(2, '0')}s.png`;
}

// ---- The worker's API (all POST, so they carry the state-change header) ----

export const CAPTURE_JOBS_PATH = '/api/capture-jobs';
export const CAPTURE_CLAIM_PATH = `${CAPTURE_JOBS_PATH}/claim`;

export function captureJobApiPath(
  jobId: string,
  action: 'heartbeat' | 'complete' | 'fail',
): string {
  return `${CAPTURE_JOBS_PATH}/${encodeURIComponent(jobId)}/${action}`;
}

/** A worker names itself; it shows in `job.claimed_by` and the log. */
export const workerIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9._:-]{1,100}$/, 'a worker id is 1-100 letters, digits or ._:-');

export const captureClaimRequestSchema = z.strictObject({ workerId: workerIdSchema });
export type CaptureClaimRequest = z.infer<typeof captureClaimRequestSchema>;

/** A claimed job as the worker gets it. */
export interface CaptureJob {
  jobId: string;
  outputId: string;
  /** A signed render URL (ADR 0002). The only request the capture browser lets through. */
  renderUrl: string;
  leaseExpiresAt: string;
  attempts: number;
  /** How often the worker renews the lease while it captures. */
  heartbeatMs: number;
  plan: CapturePlan;
}

/** `job` is null when nothing is queued. */
export interface CaptureClaimResponse {
  job: CaptureJob | null;
}

export const captureHeartbeatRequestSchema = z.strictObject({ workerId: workerIdSchema });

/** PNG files go up base64-encoded; the server checks the signature and reads the size from the header. */
export const MAX_CAPTURE_FILE_BYTES = 8 * 1024 * 1024;

export const captureFileUploadSchema = z.strictObject({
  kind: z.enum(CAPTURE_KINDS),
  /** For a thumb or still: when the frame was taken. For a contact sheet: when its last frame was taken. */
  atMs: ms,
  /** For a still: the planned time it stands for, which names the file. Equal to a `stillTimesMs` entry. */
  plannedMs: ms,
  pngBase64: z.string().min(1),
});
export type CaptureFileUpload = z.infer<typeof captureFileUploadSchema>;

export const captureCompleteRequestSchema = z.strictObject({
  workerId: workerIdSchema,
  files: z.array(captureFileUploadSchema).min(1).max(16),
  /**
   * Requests the harness blocked, for the log. The `no-network` check gets its own record; this is only a
   * count so a review can see the guard worked.
   */
  blockedRequests: z.int().min(0),
});
export type CaptureCompleteRequest = z.infer<typeof captureCompleteRequestSchema>;

export const captureFailRequestSchema = z.strictObject({
  workerId: workerIdSchema,
  error: z.string().min(1).max(2000),
  /**
   * True when the worker, not the output, was at fault (Chromium would not start, say): the job goes back to
   * the queue and counts an attempt. False fails it for good.
   */
  retry: z.boolean(),
});
export type CaptureFailRequest = z.infer<typeof captureFailRequestSchema>;

/** A refused holder-only call (lease ran out, another worker holds it) answers 409 with this. */
export interface CaptureJobRefused {
  error: string;
}

// ---- Reading captures ----

export function outputCapturesApiPath(outputId: string): string {
  return `/api/outputs/${encodeURIComponent(outputId)}/captures`;
}

export interface CaptureInfo {
  id: string;
  outputId: string;
  jobId: string | null;
  kind: string;
  /** `1280x720`: the page's viewport, not the image size. */
  viewport: string;
  width: number;
  height: number;
  /** How far into the piece the capture reaches: a still's moment, a contact sheet's last frame. */
  durationMs: number;
  clock: CaptureClock;
  /** Relative to DATA_DIR, forward slashes. */
  path: string;
  bytes: number;
  sha256: string;
  createdAt: string;
}
