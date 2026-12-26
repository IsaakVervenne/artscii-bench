// Clips and exports (ADR 0016): the capture worker records an output in real time and encodes a GIF, an
// MP4 and the 9:16 TikTok export with ffmpeg. The clips are captures of the output (a `capture` row each, in the
// export job's folder under `captures/`); "exporting" one copies it into `DATA_DIR/exports/` for posting.
import { z } from 'zod';
import { workerIdSchema } from './captures.ts';

/** The job kind in the `job` table. */
export const EXPORT_JOB_KIND = 'export';

/** The `capture.kind` of each clip. The column has no CHECK, so these sit next to the capture job's stills. */
export const CLIP_KINDS = ['gif', 'mp4', 'tiktok'] as const;
export type ClipKind = (typeof CLIP_KINDS)[number];

/** The two page sizes a clip is recorded at; every recording runs the piece from its load event. */
export type RecordingId = 'landscape' | 'portrait';

export interface RecordingSpec {
  /** The page's viewport in CSS px, at device scale 1, so frames have the same size. */
  viewport: { width: number; height: number };
}

/**
 * The two viewports every prompt lists (`viewports: [1280x720, 1080x1920]`), the ones the `responsive` check loads
 * the piece at too.
 */
export const RECORDINGS: Record<RecordingId, RecordingSpec> = {
  landscape: { viewport: { width: 1280, height: 720 } },
  portrait: { viewport: { width: 1080, height: 1920 } },
};

export interface ClipSpec {
  label: string;
  recording: RecordingId;
  width: number;
  height: number;
  fps: number;
  format: 'gif' | 'mp4';
  extension: 'gif' | 'mp4';
  contentType: string;
  /** Name part of an exported file: `<slug>-v<N>-<suffix>-<capture id>.<ext>`. */
  suffix: string;
}

export const CLIP_SPECS: Record<ClipKind, ClipSpec> = {
  gif: {
    label: 'GIF',
    recording: 'landscape',
    width: 640,
    height: 360,
    fps: 15,
    format: 'gif',
    extension: 'gif',
    contentType: 'image/gif',
    suffix: 'gif',
  },
  mp4: {
    label: 'MP4',
    recording: 'landscape',
    width: 1280,
    height: 720,
    fps: 30,
    format: 'mp4',
    extension: 'mp4',
    contentType: 'video/mp4',
    suffix: 'mp4',
  },
  tiktok: {
    label: '9:16 TikTok',
    recording: 'portrait',
    width: 1080,
    height: 1920,
    fps: 30,
    format: 'mp4',
    extension: 'mp4',
    contentType: 'video/mp4',
    suffix: 'tiktok-9x16',
  },
};

/** The file a clip gets inside its export job's folder; the server names it, never the worker. */
export function clipFileName(kind: ClipKind): string {
  return kind === 'tiktok' ? 'tiktok.mp4' : `clip.${CLIP_SPECS[kind].extension}`;
}

/** How long the optional title card shows before the piece. */
export const TITLE_CARD_MS = 2000;

/** Recording length when the prompt has no `duration_s` (a static or interactive piece). */
export const DEFAULT_EXPORT_DURATION_S = 8;
export const MIN_EXPORT_DURATION_S = 1;
export const MAX_EXPORT_DURATION_S = 30;

/** A clip on the wire and on disk. A 30 s 1080x1920 clip of dense coloured text stays well below it. */
export const MAX_CLIP_BYTES = 64 * 1024 * 1024;

const titleText = z
  .string()
  .max(120)
  .regex(/^[^\p{Cc}]*$/u, 'no control characters');

/** What the worker records and encodes, fixed by the server when the job is queued. */
export const exportPlanSchema = z.strictObject({
  kinds: z
    .array(z.enum(CLIP_KINDS))
    .min(1)
    .max(CLIP_KINDS.length)
    .refine((k) => new Set(k).size === k.length, 'each kind once'),
  /** Real-time recording length, from the load event. */
  durationMs: z
    .int()
    .min(MIN_EXPORT_DURATION_S * 1000)
    .max(MAX_EXPORT_DURATION_S * 1000),
  /** Drawn by the worker before the piece: the prompt's title and the target's label. Null for none. */
  titleCard: z.strictObject({ title: titleText.min(1), subtitle: titleText }).nullable(),
  /** The whole job, recordings and encoding; past it the worker stops and fails the job. */
  timeoutMs: z.int().min(10_000).max(900_000),
});
export type ExportPlan = z.infer<typeof exportPlanSchema>;

export const exportJobPayloadSchema = z.strictObject({
  outputId: z.string().min(1),
  plan: exportPlanSchema,
});
export type ExportJobPayload = z.infer<typeof exportJobPayloadSchema>;

/** Which recordings a plan needs, in a fixed order. */
export function recordingsFor(kinds: readonly ClipKind[]): RecordingId[] {
  const needed = new Set(kinds.map((k) => CLIP_SPECS[k].recording));
  return (['landscape', 'portrait'] as const).filter((r) => needed.has(r));
}

/**
 * Enough time for each recording in real time, the browser around it, and ffmpeg on a slow CPU (a 1080x1920
 * H.264 encode runs at a few times real time on the capture container).
 */
export function exportTimeoutMs(kinds: readonly ClipKind[], durationMs: number): number {
  const recordings = recordingsFor(kinds).length;
  // A GIF takes two ffmpeg passes, a palette and the clip (ADR 0017).
  const encodes = kinds.length + (kinds.includes('gif') ? 1 : 0);
  return Math.min(
    900_000,
    30_000 + recordings * (durationMs + 15_000) + encodes * (durationMs * 6 + 20_000),
  );
}

// ---- The worker's API (all POST, capture token) ----

export const EXPORT_JOBS_PATH = '/api/export-jobs';
export const EXPORT_CLAIM_PATH = `${EXPORT_JOBS_PATH}/claim`;

export function exportJobApiPath(
  jobId: string,
  action: 'heartbeat' | 'clips' | 'complete' | 'fail',
): string {
  return `${EXPORT_JOBS_PATH}/${encodeURIComponent(jobId)}/${action}`;
}

export const exportClaimRequestSchema = z.strictObject({ workerId: workerIdSchema });

export interface ExportJob {
  jobId: string;
  outputId: string;
  /** A signed render URL (ADR 0002); the only request the capture browser lets through. */
  renderUrl: string;
  leaseExpiresAt: string;
  attempts: number;
  heartbeatMs: number;
  plan: ExportPlan;
}

export interface ExportClaimResponse {
  job: ExportJob | null;
}

export const exportHeartbeatRequestSchema = z.strictObject({ workerId: workerIdSchema });

/** One clip per request, so no body holds more than one file. */
export const clipUploadSchema = z.strictObject({
  workerId: workerIdSchema,
  kind: z.enum(CLIP_KINDS),
  /** How much of the piece the clip shows, title card left out: the real recording length. */
  durationMs: z
    .int()
    .min(0)
    .max(MAX_EXPORT_DURATION_S * 1000 + 5000),
  dataBase64: z.string().min(1),
});
export type ClipUpload = z.infer<typeof clipUploadSchema>;

export const exportCompleteRequestSchema = z.strictObject({ workerId: workerIdSchema });

export const exportFailRequestSchema = z.strictObject({
  workerId: workerIdSchema,
  error: z.string().min(1).max(2000),
  /** True when the worker was at fault and another attempt may succeed. */
  retry: z.boolean(),
});

// ---- The UI's API ----

export function outputExportApiPath(outputId: string): string {
  return `/api/outputs/${encodeURIComponent(outputId)}/export`;
}

export function outputExportJobsApiPath(outputId: string): string {
  return `/api/outputs/${encodeURIComponent(outputId)}/export-jobs`;
}

export const EXPORTS_PATH = '/api/exports';

export function clipDownloadPath(captureId: string): string {
  return `/api/clips/${encodeURIComponent(captureId)}/download`;
}

export const exportRequestSchema = z.strictObject({
  kinds: exportPlanSchema.shape.kinds,
  durationS: z.int().min(MIN_EXPORT_DURATION_S).max(MAX_EXPORT_DURATION_S),
  titleCard: z.boolean(),
});
export type ExportRequest = z.infer<typeof exportRequestSchema>;

export const exportClipRequestSchema = z.strictObject({
  captureId: z.string().regex(/^[0-9A-Z]{26}$/),
});
export type ExportClipRequest = z.infer<typeof exportClipRequestSchema>;

export interface ExportClipResponse {
  /** The file name under `DATA_DIR/exports/`. */
  name: string;
  /** False when the clip was already there; nothing is overwritten. */
  created: boolean;
}

export type ExportJobStatus = 'queued' | 'claimed' | 'done' | 'failed';

export interface ExportJobInfo {
  jobId: string;
  status: ExportJobStatus;
  kinds: ClipKind[];
  durationMs: number;
  titleCard: boolean;
  attempts: number;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ClipInfo {
  captureId: string;
  jobId: string | null;
  kind: ClipKind;
  /** The page's viewport, `1280x720`; the clip's own size is `width` x `height`. */
  viewport: string;
  width: number;
  height: number;
  durationMs: number;
  clock: 'realtime' | 'fake';
  bytes: number;
  createdAt: string;
  titleCard: boolean;
  /** The name it has, or would get, under `DATA_DIR/exports/`. */
  exportName: string;
  exported: boolean;
}

export interface ExportView {
  output: {
    id: string;
    promptLabel: string;
    promptTitle: string;
    targetLabel: string;
    model: string;
    /** The prompt's loop length, when it has one. */
    durationS: number | null;
  };
  defaultDurationS: number;
  /** What the title card would say. */
  titleCard: { title: string; subtitle: string };
  jobs: ExportJobInfo[];
  clips: ClipInfo[];
}

// ---- Reading a clip's header ----

export interface ClipHeader {
  format: 'gif' | 'mp4';
  width: number;
  height: number;
}

const ascii = (bytes: Uint8Array, from: number, to: number): string =>
  String.fromCharCode(...bytes.subarray(from, to));

function gifHeader(bytes: Uint8Array, view: DataView): ClipHeader | null {
  if (bytes.length < 10) return null;
  const sig = ascii(bytes, 0, 6);
  if (sig !== 'GIF89a' && sig !== 'GIF87a') return null;
  return { format: 'gif', width: view.getUint16(6, true), height: view.getUint16(8, true) };
}

interface Box {
  type: string;
  start: number;
  end: number;
}

function boxes(bytes: Uint8Array, view: DataView, from: number, to: number): Box[] {
  const found: Box[] = [];
  let at = from;
  while (at + 8 <= to) {
    let size = view.getUint32(at);
    const type = ascii(bytes, at + 4, at + 8);
    let header = 8;
    if (size === 1) {
      if (at + 16 > to) break;
      const big = view.getBigUint64(at + 8);
      if (big > BigInt(to - at)) break;
      size = Number(big);
      header = 16;
    } else if (size === 0) {
      size = to - at;
    }
    if (size < header || at + size > to) break;
    found.push({ type, start: at + header, end: at + size });
    at += size;
  }
  return found;
}

/** Width and height from the first video track's `tkhd` box (16.16 fixed point). */
function mp4Header(bytes: Uint8Array, view: DataView): ClipHeader | null {
  const top = boxes(bytes, view, 0, bytes.length);
  if (top[0]?.type !== 'ftyp') return null;
  const moov = top.find((b) => b.type === 'moov');
  if (!moov) return null;
  for (const trak of boxes(bytes, view, moov.start, moov.end).filter((b) => b.type === 'trak')) {
    const tkhd = boxes(bytes, view, trak.start, trak.end).find((b) => b.type === 'tkhd');
    if (!tkhd || tkhd.start >= tkhd.end) continue;
    const version = view.getUint8(tkhd.start);
    const sizeAt = tkhd.start + (version === 1 ? 88 : 76);
    if (sizeAt + 8 > tkhd.end) continue;
    const width = view.getUint32(sizeAt) >>> 16;
    const height = view.getUint32(sizeAt + 4) >>> 16;
    if (width > 0 && height > 0) return { format: 'mp4', width, height };
  }
  return null;
}

/** The format and size of a GIF or an MP4, read from its header; null for anything else. */
export function readClipHeader(bytes: Uint8Array): ClipHeader | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return gifHeader(bytes, view) ?? mp4Header(bytes, view);
}
