// The server side of clips and exports (ADR 0016). The user asks for an export of one output; that queues an
// `export` job, which the capture worker claims like a capture job (ADR 0011): it gets a signed render URL and
// the plan, never a file path. Its clips come back one per request into a staging folder for that attempt, and
// `complete` moves them into the job's folder under the output's `captures/` with one `capture` row each.
// Exporting a clip copies it into DATA_DIR/exports/ under a name the server builds; nothing is overwritten.
import { createHash } from 'node:crypto';
import {
  constants,
  copyFileSync,
  existsSync,
  readdirSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { ulid } from 'ulid';
import { JOB_HEARTBEAT_MS } from '@artscii/shared/launcher';
import { CAPTURES_DIR } from '@artscii/shared/captures';
import {
  CLIP_KINDS,
  CLIP_SPECS,
  DEFAULT_EXPORT_DURATION_S,
  EXPORT_JOB_KIND,
  MAX_CLIP_BYTES,
  MAX_EXPORT_DURATION_S,
  MIN_EXPORT_DURATION_S,
  RECORDINGS,
  clipFileName,
  exportJobPayloadSchema,
  exportTimeoutMs,
  readClipHeader,
  type ClipInfo,
  type ClipKind,
  type ClipUpload,
  type ExportClipResponse,
  type ExportJob,
  type ExportJobInfo,
  type ExportJobPayload,
  type ExportJobStatus,
  type ExportPlan,
  type ExportRequest,
  type ExportView,
} from '@artscii/shared/exports';
import { versionLabel } from '@artscii/shared/prompts';
import type { Db } from '../db/database.ts';
import type { FinishResult, JobQueue, LeaseResult } from '../jobs/queue.ts';
import { resolveOutputPath } from '../outputs/storage.ts';
import type { OutputResolver } from '../render/resolver.ts';
import type { RenderSigner } from '../render/signing.ts';

/** Under DATA_DIR: the files picked for posting. */
export const EXPORTS_DIR = 'exports';
/** Under DATA_DIR: clips of a running export job, one folder per job and attempt, removed when it ends. */
export const STAGING_DIR = path.join('tmp', 'export-jobs');

/** Job and capture ids are ULIDs; the pattern keeps one safe as a folder or file name part. */
const ULID_PATTERN = /^[0-9A-Z]{26}$/;
/** Jobs shown on the export page, newest first. */
const JOBS_SHOWN = 20;
const CLIP_KIND_LIST = CLIP_KINDS.map((k) => `'${k}'`).join(', ');

export interface ExportStoreOptions {
  db: Db;
  dataDir: string;
  queue: JobQueue;
  signer: RenderSigner;
  resolver: OutputResolver;
  /** Public base of the render listener, e.g. http://127.0.0.1:8788. */
  renderOrigin: string;
  now?: () => Date;
}

type Refused = { ok: false; status: 400 | 404 | 409; error: string };

export interface ClipFile {
  path: string;
  name: string;
  contentType: string;
  bytes: number;
}

export interface ExportStore {
  view(outputId: string): ExportView | null;
  request(outputId: string, request: ExportRequest): { ok: true; jobId: string } | Refused;
  claim(workerId: string): Promise<ExportJob | null>;
  heartbeat(jobId: string, workerId: string): LeaseResult;
  uploadClip(jobId: string, upload: ClipUpload): { ok: true } | Refused;
  complete(jobId: string, workerId: string): { ok: true; clips: number } | Refused;
  fail(jobId: string, workerId: string, error: string, retry: boolean): FinishResult;
  exportClip(captureId: string): ({ ok: true } & ExportClipResponse) | Refused;
  clipFile(captureId: string): ClipFile | null;
}

interface OutputContext {
  id: string;
  path: string;
  slug: string;
  version: number;
  title: string;
  params_json: string;
  target_label: string;
  model: string;
}

interface JobRow {
  id: string;
  status: string;
  attempts: number;
  error: string | null;
  payload_json: string;
  created_at: string;
  updated_at: string;
}

interface ClipRow {
  id: string;
  job_id: string | null;
  kind: ClipKind;
  viewport: string;
  width: number;
  height: number;
  duration_ms: number;
  clock: 'realtime' | 'fake';
  path: string;
  bytes: number;
  created_at: string;
  output_id: string;
}

/** What `uploadClip` leaves next to a staged clip for `complete`. */
interface StagedMeta {
  durationMs: number;
  width: number;
  height: number;
}

function parsePayload(json: string): ExportJobPayload | null {
  try {
    const parsed = exportJobPayloadSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Title-card text: one line, no control characters, within the plan's limit. */
function cardText(text: string): string {
  return text
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function isCode(err: unknown, code: string): boolean {
  return err instanceof Error && 'code' in err && err.code === code;
}

/**
 * The prompt and target of one output, for the export page and the title card. A flagged run is included: an
 * export is something the user asks for by hand for one output, it counts nothing.
 */
function outputContextQuery(db: Db) {
  return db.prepare<[string], OutputContext>(
    `SELECT o.id, o.path, p.slug, v.version, v.title, v.params_json, t.label AS target_label, t.model
     FROM output o
     JOIN run r ON r.id = o.run_id
     JOIN prompt_version v ON v.id = r.prompt_version_id
     JOIN prompt p ON p.id = v.prompt_id
     JOIN target t ON t.id = r.target_id
     WHERE o.id = ?`,
  );
}

export function createExportStore(options: ExportStoreOptions): ExportStore {
  const { db, dataDir, queue, signer, resolver, renderOrigin } = options;
  const now = options.now ?? (() => new Date());
  const exportsDir = path.join(dataDir, EXPORTS_DIR);
  const stagingRoot = path.join(dataDir, STAGING_DIR);

  const outputContext = outputContextQuery(db);
  const openJob = db.prepare<[string], { id: string }>(
    `SELECT id FROM job
     WHERE kind = '${EXPORT_JOB_KIND}' AND status IN ('queued', 'claimed')
       AND json_extract(payload_json, '$.outputId') = ?
     LIMIT 1`,
  );
  const jobsOf = db.prepare<[string, number], JobRow>(
    `SELECT id, status, attempts, error, payload_json, created_at, updated_at FROM job
     WHERE kind = '${EXPORT_JOB_KIND}' AND json_extract(payload_json, '$.outputId') = ?
     ORDER BY created_at DESC, id DESC
     LIMIT ?`,
  );
  const jobPayload = db.prepare<[string], { payload_json: string }>(
    `SELECT payload_json FROM job WHERE id = ? AND kind = '${EXPORT_JOB_KIND}'`,
  );
  const clipsOf = db.prepare<[string], ClipRow>(
    `SELECT id, job_id, kind, viewport, width, height, duration_ms, clock, path, bytes, created_at, output_id
     FROM capture WHERE output_id = ? AND kind IN (${CLIP_KIND_LIST})
     ORDER BY created_at DESC, id DESC`,
  );
  const clipById = db.prepare<[string], ClipRow>(
    `SELECT id, job_id, kind, viewport, width, height, duration_ms, clock, path, bytes, created_at, output_id
     FROM capture WHERE id = ? AND kind IN (${CLIP_KIND_LIST})`,
  );
  const insert = db.prepare(
    `INSERT INTO capture (id, output_id, job_id, kind, viewport, width, height, duration_ms, clock, path, bytes,
                          sha256, created_at)
     VALUES (@id, @outputId, @jobId, @kind, @viewport, @width, @height, @durationMs, 'realtime', @path, @bytes,
             @sha256, @createdAt)`,
  );

  function promptDurationS(ctx: OutputContext): number | null {
    try {
      const value = (JSON.parse(ctx.params_json) as { duration_s?: unknown }).duration_s;
      return typeof value === 'number' && value > 0 ? value : null;
    } catch {
      return null;
    }
  }

  /** The prompt's loop length, rounded and kept within what a recording may last. */
  function defaultDurationS(ctx: OutputContext): number {
    const own = promptDurationS(ctx);
    if (own === null) return DEFAULT_EXPORT_DURATION_S;
    return Math.min(MAX_EXPORT_DURATION_S, Math.max(MIN_EXPORT_DURATION_S, Math.round(own)));
  }

  function titleCardOf(ctx: OutputContext): { title: string; subtitle: string } {
    return {
      title: cardText(ctx.title) || versionLabel(ctx.slug, ctx.version),
      subtitle: cardText(ctx.target_label || ctx.model),
    };
  }

  /** Built from the prompt, the kind and the capture id only, so no request text reaches a file name. */
  function exportName(ctx: OutputContext, clip: ClipRow): string {
    const spec = CLIP_SPECS[clip.kind];
    return `${ctx.slug}-v${ctx.version}-${spec.suffix}-${clip.id}.${spec.extension}`;
  }

  /** The job is an export job held by this worker under a live lease. */
  function held(
    jobId: string,
    workerId: string,
  ): { ok: true; payload: ExportJobPayload; attempts: number } | Refused {
    if (!ULID_PATTERN.test(jobId))
      return { ok: false, status: 404, error: `No export job ${jobId}.` };
    const info = queue.get(jobId);
    const row = info && jobPayload.get(jobId);
    const payload = row && parsePayload(row.payload_json);
    if (!info || !payload) return { ok: false, status: 404, error: `No export job ${jobId}.` };
    if (
      info.status !== 'claimed' ||
      info.claimedBy !== workerId ||
      info.leaseExpiresAt === null ||
      info.leaseExpiresAt <= now().toISOString()
    ) {
      return {
        ok: false,
        status: 409,
        error: `Job ${jobId} is not held by ${workerId} (it is ${info.status}); drop this export.`,
      };
    }
    return { ok: true, payload, attempts: info.attempts };
  }

  const stagingOf = (jobId: string, attempts: number) =>
    path.join(stagingRoot, jobId, `a${attempts}`);
  const dropStaging = (jobId: string) =>
    rmSync(path.join(stagingRoot, jobId), { recursive: true, force: true });
  const isExportJob = (jobId: string): boolean =>
    ULID_PATTERN.test(jobId) && queue.get(jobId)?.kind === EXPORT_JOB_KIND;
  /**
   * Removes the staging folders of jobs nobody holds any more. A job whose last lease ran out is failed by the
   * queue's sweep, which knows nothing of these folders; without this they would stay under DATA_DIR/tmp.
   */
  function sweepStaging(): void {
    if (!existsSync(stagingRoot)) return;
    for (const jobId of readdirSync(stagingRoot)) {
      if (queue.get(jobId)?.status !== 'claimed') dropStaging(jobId);
    }
  }

  return {
    view(outputId) {
      const ctx = outputContext.get(outputId);
      if (!ctx) return null;
      const jobs: ExportJobInfo[] = [];
      const cards = new Map<string, boolean>();
      for (const row of jobsOf.all(outputId, JOBS_SHOWN)) {
        const payload = parsePayload(row.payload_json);
        if (!payload) continue;
        cards.set(row.id, payload.plan.titleCard !== null);
        jobs.push({
          jobId: row.id,
          status: row.status as ExportJobStatus,
          kinds: payload.plan.kinds,
          durationMs: payload.plan.durationMs,
          titleCard: payload.plan.titleCard !== null,
          attempts: row.attempts,
          error: row.error,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        });
      }
      const clips: ClipInfo[] = clipsOf.all(outputId).map((row) => {
        const name = exportName(ctx, row);
        let titleCard = row.job_id ? cards.get(row.job_id) : undefined;
        if (titleCard === undefined && row.job_id) {
          const payload = parsePayload(jobPayload.get(row.job_id)?.payload_json ?? '');
          titleCard = payload ? payload.plan.titleCard !== null : false;
        }
        return {
          captureId: row.id,
          jobId: row.job_id,
          kind: row.kind,
          viewport: row.viewport,
          width: row.width,
          height: row.height,
          durationMs: row.duration_ms,
          clock: row.clock,
          bytes: row.bytes,
          createdAt: row.created_at,
          titleCard: titleCard ?? false,
          exportName: name,
          exported: existsSync(path.join(exportsDir, name)),
        };
      });
      return {
        output: {
          id: ctx.id,
          promptLabel: versionLabel(ctx.slug, ctx.version),
          promptTitle: ctx.title,
          targetLabel: ctx.target_label,
          model: ctx.model,
          durationS: promptDurationS(ctx),
        },
        defaultDurationS: defaultDurationS(ctx),
        titleCard: titleCardOf(ctx),
        jobs,
        clips,
      };
    },

    request(outputId, request) {
      const ctx = outputContext.get(outputId);
      if (!ctx) {
        return {
          ok: false,
          status: 404,
          error: 'No output with this id. Open it from the run list.',
        };
      }
      // One export at a time per output: a second click while the first records would only record twice.
      if (openJob.get(outputId)) {
        return {
          ok: false,
          status: 409,
          error: 'An export of this output is already queued or recording. Wait for it to finish.',
        };
      }
      const durationMs = request.durationS * 1000;
      const plan: ExportPlan = {
        kinds: CLIP_KINDS.filter((k) => request.kinds.includes(k)),
        durationMs,
        titleCard: request.titleCard ? titleCardOf(ctx) : null,
        timeoutMs: exportTimeoutMs(request.kinds, durationMs),
      };
      const payload: ExportJobPayload = { outputId, plan };
      return { ok: true, jobId: queue.enqueue(EXPORT_JOB_KIND, payload) };
    },

    async claim(workerId) {
      for (;;) {
        const claimed = queue.claim(workerId, { kinds: [EXPORT_JOB_KIND] });
        sweepStaging();
        if (!claimed) return null;
        // Leftovers of an earlier attempt whose lease ran out; its worker can no longer upload.
        dropStaging(claimed.id);
        const parsed = exportJobPayloadSchema.safeParse(claimed.payload);
        if (!parsed.success) {
          queue.fail(
            claimed.id,
            workerId,
            `The job's payload does not match this version of ArtSCII (${parsed.error.issues[0]?.message ?? 'invalid'}).`,
          );
          continue;
        }
        const { outputId, plan } = parsed.data;
        if (!(await resolver.resolve(outputId))) {
          queue.fail(
            claimed.id,
            workerId,
            `Output ${outputId} has no index.html under DATA_DIR any more, so there is nothing to record.`,
          );
          continue;
        }
        const { path: renderPath } = signer.sign(outputId);
        return {
          jobId: claimed.id,
          outputId,
          renderUrl: `${renderOrigin}${renderPath}`,
          leaseExpiresAt: claimed.leaseExpiresAt,
          attempts: claimed.attempts,
          heartbeatMs: JOB_HEARTBEAT_MS,
          plan,
        };
      }
    },

    heartbeat(jobId, workerId) {
      if (!isExportJob(jobId)) return { ok: false, reason: `No export job ${jobId}.` };
      return queue.heartbeat(jobId, workerId);
    },

    uploadClip(jobId, upload) {
      const job = held(jobId, upload.workerId);
      if (!job.ok) return job;
      const spec = CLIP_SPECS[upload.kind];
      if (!job.payload.plan.kinds.includes(upload.kind)) {
        return { ok: false, status: 400, error: `This job did not ask for a ${spec.label} clip.` };
      }
      const data = Buffer.from(upload.dataBase64, 'base64');
      if (data.length > MAX_CLIP_BYTES) {
        return {
          ok: false,
          status: 400,
          error: `The ${spec.label} clip is larger than ${MAX_CLIP_BYTES} bytes.`,
        };
      }
      const header = readClipHeader(data);
      if (!header || header.format !== spec.format) {
        return {
          ok: false,
          status: 400,
          error: `The ${spec.label} clip is not a ${spec.format.toUpperCase()}.`,
        };
      }
      if (header.width !== spec.width || header.height !== spec.height) {
        return {
          ok: false,
          status: 400,
          error: `The ${spec.label} clip is ${header.width}x${header.height}, not ${spec.width}x${spec.height}.`,
        };
      }
      const dir = stagingOf(jobId, job.attempts);
      mkdirSync(dir, { recursive: true });
      const name = clipFileName(upload.kind);
      try {
        writeFileSync(path.join(dir, name), data, { flag: 'wx' });
      } catch (err) {
        if (isCode(err, 'EEXIST')) {
          return { ok: false, status: 409, error: `The ${spec.label} clip was sent twice.` };
        }
        throw err;
      }
      const meta: StagedMeta = {
        durationMs: upload.durationMs,
        width: header.width,
        height: header.height,
      };
      writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(meta), { flag: 'wx' });
      return { ok: true };
    },

    complete(jobId, workerId) {
      const job = held(jobId, workerId);
      if (!job.ok) return job;
      const { outputId, plan } = job.payload;
      const staged = stagingOf(jobId, job.attempts);
      const missing = plan.kinds.filter(
        (k) =>
          !existsSync(path.join(staged, clipFileName(k))) ||
          !existsSync(path.join(staged, `${clipFileName(k)}.json`)),
      );
      if (missing.length > 0) {
        return {
          ok: false,
          status: 400,
          error: `Missing ${missing.map((k) => CLIP_SPECS[k].label).join(', ')}; upload every clip first.`,
        };
      }
      const ctx = outputContext.get(outputId);
      const indexFile = ctx && resolveOutputPath(dataDir, ctx.path);
      if (!ctx || !indexFile)
        return { ok: false, status: 404, error: `Output ${outputId} is gone.` };

      const relativeDir = [path.posix.dirname(ctx.path), CAPTURES_DIR, jobId].join('/');
      const dir = path.join(path.dirname(indexFile), CAPTURES_DIR, jobId);
      mkdirSync(path.dirname(dir), { recursive: true });
      try {
        mkdirSync(dir);
      } catch (err) {
        if (isCode(err, 'EEXIST')) {
          queue.fail(
            jobId,
            workerId,
            `${relativeDir} already exists from an earlier attempt; clips are never overwritten. Remove the folder and export again.`,
          );
          dropStaging(jobId);
          return { ok: false, status: 409, error: `${relativeDir} already exists.` };
        }
        throw err;
      }
      const at = now().toISOString();
      try {
        const files = plan.kinds.map((kind) => {
          const name = clipFileName(kind);
          const meta = JSON.parse(
            readFileSync(path.join(staged, `${name}.json`), 'utf8'),
          ) as StagedMeta;
          copyFileSync(path.join(staged, name), path.join(dir, name), constants.COPYFILE_EXCL);
          const data = readFileSync(path.join(dir, name));
          return { kind, name, meta, data };
        });
        db.transaction(() => {
          for (const file of files) {
            const { viewport } = RECORDINGS[CLIP_SPECS[file.kind].recording];
            insert.run({
              id: ulid(),
              outputId,
              jobId,
              kind: file.kind,
              viewport: `${viewport.width}x${viewport.height}`,
              width: file.meta.width,
              height: file.meta.height,
              durationMs: file.meta.durationMs,
              path: `${relativeDir}/${file.name}`,
              bytes: file.data.length,
              sha256: createHash('sha256').update(file.data).digest('hex'),
              createdAt: at,
            });
          }
          const done = queue.complete(jobId, workerId);
          if (!done.ok) throw new Error(done.reason);
        })();
        return { ok: true, clips: files.length };
      } catch (err) {
        rmSync(dir, { recursive: true, force: true });
        if (err instanceof Error && !('code' in err))
          return { ok: false, status: 409, error: err.message };
        throw err;
      } finally {
        dropStaging(jobId);
      }
    },

    fail(jobId, workerId, error, retry) {
      if (!isExportJob(jobId)) return { ok: false, reason: `No export job ${jobId}.` };
      const result = retry
        ? queue.release(jobId, workerId, error)
        : queue.fail(jobId, workerId, error);
      if (result.ok) dropStaging(jobId);
      return result;
    },

    exportClip(captureId) {
      const clip = ULID_PATTERN.test(captureId) ? clipById.get(captureId) : undefined;
      const ctx = clip && outputContext.get(clip.output_id);
      const source = clip && resolveOutputPath(dataDir, clip.path);
      if (!clip || !ctx || !source || !existsSync(source)) {
        return { ok: false, status: 404, error: 'No such clip. Reload the export page.' };
      }
      const name = exportName(ctx, clip);
      mkdirSync(exportsDir, { recursive: true });
      try {
        copyFileSync(source, path.join(exportsDir, name), constants.COPYFILE_EXCL);
      } catch (err) {
        if (isCode(err, 'EEXIST')) return { ok: true, name, created: false };
        throw err;
      }
      return { ok: true, name, created: true };
    },

    clipFile(captureId) {
      const clip = ULID_PATTERN.test(captureId) ? clipById.get(captureId) : undefined;
      const ctx = clip && outputContext.get(clip.output_id);
      const file = clip && resolveOutputPath(dataDir, clip.path);
      if (!clip || !ctx || !file || !existsSync(file)) return null;
      return {
        path: file,
        name: exportName(ctx, clip),
        contentType: CLIP_SPECS[clip.kind].contentType,
        bytes: statSync(file).size,
      };
    },
  };
}
