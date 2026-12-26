// The ManualAdapter: the user copies the composed prompt into any model and pastes or uploads
// the answer. Each submission becomes one batch with one run and one turn on the virtual `manual` host, and,
// when the collection rules find the HTML, one round-0 output.
import { createHash } from 'node:crypto';
import { ulid } from 'ulid';
import {
  COLLECTION_FAILURE_MESSAGES,
  MANUAL_HOST_ID,
  type ManualRunRequest,
  type ManualRunResponse,
} from '@artscii/shared/runs';
import { versionLabel } from '@artscii/shared/prompts';
import type { Db } from '../db/database.ts';
import { tooLargeMessage } from '../outputs/config.ts';
import { createBatch, SettingsError } from '../settings/service.ts';
import {
  outputRelativePath,
  removeOutputDir,
  writeOutputFiles,
  type OutputMeta,
} from '../outputs/storage.ts';
import { collectManualAnswer } from './collect.ts';
import { composeFromRow, dbFlag, findPromptVersion } from './prompt-version.ts';

/** A request ArtSCII refuses before storing anything, with the HTTP status and what to do about it. */
export class RunRequestError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'RunRequestError';
    this.statusCode = statusCode;
  }
}

export interface ManualAdapterOptions {
  db: Db;
  dataDir: string;
  maxOutputBytes: number;
  now?: () => Date;
}

export interface ManualAdapter {
  /** Records the run; throws `RunRequestError` when the request is refused and nothing was stored. */
  submit(request: ManualRunRequest): ManualRunResponse;
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

export function createManualAdapter(options: ManualAdapterOptions): ManualAdapter {
  const { db, dataDir, maxOutputBytes } = options;
  const now = options.now ?? (() => new Date());

  const findTarget = db.prepare<[string, string, string], { id: string }>(
    `SELECT id FROM target
     WHERE host_id = ? AND model = ? AND family = ? AND provider_instance_id IS NULL`,
  );
  const insertTarget = db.prepare(
    `INSERT INTO target (id, host_id, account_id, provider_instance_id, harness, model, family,
                         options_json, label, enabled, created_at)
     VALUES (@id, @hostId, NULL, NULL, NULL, @model, @family, '{}', @label, 1, @createdAt)`,
  );
  const insertRun = db.prepare(
    `INSERT INTO run (id, batch_id, prompt_version_id, target_id, purpose, mode, web_allowed,
                      subagents_allowed, solid_backing_allowed, composed_sha256, status, error, created_at)
     VALUES (@id, @batchId, @promptVersionId, @targetId, 'generate', @mode, @webAllowed,
             @subagentsAllowed, @solidBackingAllowed, @composedSha256, @status, @error, @createdAt)`,
  );
  const insertTurn = db.prepare(
    `INSERT INTO turn (id, run_id, ordinal, kind, message_sha256, requested_at, completed_at, status, error)
     VALUES (@id, @runId, 0, 'initial', @messageSha256, @at, @at, @status, @error)`,
  );
  const insertOutput = db.prepare(
    `INSERT INTO output (id, run_id, turn_id, parent_output_id, round, source, extraction, warnings_json,
                         sha256, bytes, path, created_at)
     VALUES (@id, @runId, @turnId, NULL, 0, 'manual', @extraction, @warnings, @sha256, @bytes, @path,
             @createdAt)`,
  );

  return {
    submit(request) {
      const row = findPromptVersion(db, request.slug, request.version);
      if (!row) {
        throw new RunRequestError(
          404,
          `No released prompt version ${versionLabel(request.slug, request.version)}. Pick one from the list.`,
        );
      }
      const composed = composeFromRow(row, {
        mode: request.mode,
        webAllowed: request.webAllowed,
        subagentsAllowed: request.subagentsAllowed,
        solidBackingAllowed: request.solidBackingAllowed === true,
      });
      if (composed.sha256 !== request.composedSha256) {
        throw new RunRequestError(
          409,
          'The prompt for these settings differs from the one you copied. Copy the prompt shown now, send ' +
            'it to the model again, and paste that answer.',
        );
      }

      const collected = collectManualAnswer(request.answer);
      const bytes = collected.ok ? Buffer.byteLength(collected.html, 'utf8') : 0;
      if (collected.ok && bytes > maxOutputBytes) {
        throw new RunRequestError(413, tooLargeMessage(bytes, maxOutputBytes));
      }

      const startedAt = now();
      const at = startedAt.toISOString();
      const runId = ulid();
      const turnId = ulid();
      // Generated either way; inserted only when the collection found the HTML.
      const outputId = ulid();
      const status = collected.ok ? 'done' : 'failed';
      const error = collected.ok ? null : collected.error;
      // Assigned inside the transaction callback, which control-flow analysis does not follow.
      let writtenDir = null as string | null;
      let batchId = '';

      try {
        db.transaction(() => {
          let targetId = findTarget.get(MANUAL_HOST_ID, request.model, request.family)?.id;
          if (!targetId) {
            targetId = ulid();
            insertTarget.run({
              id: targetId,
              hostId: MANUAL_HOST_ID,
              model: request.model,
              family: request.family,
              label: `manual / ${request.model}`,
              createdAt: at,
            });
          }
          // The same snapshot shape as launched batches (ADR 0009), so readers need one format. Only the
          // batch-scoped keys the form knows are overridden; the rest resolve from the global settings.
          batchId = createBatch(
            db,
            {
              presetId: null,
              override: {
                'run.mode': composed.mode,
                'run.webSearch': composed.webAllowed,
                'run.subagents': composed.subagentsAllowed,
                // A v1 prompt has no such rule; the snapshot then keeps the global value, as for any key the
                // form does not set.
                ...(composed.solidBackingAllowed === null
                  ? {}
                  : { 'run.solidBacking': composed.solidBackingAllowed }),
                'run.repeats': 1,
                'host.runs': MANUAL_HOST_ID,
              },
            },
            startedAt,
          ).id;
          insertRun.run({
            id: runId,
            batchId,
            promptVersionId: row.id,
            targetId,
            mode: composed.mode,
            webAllowed: composed.webAllowed ? 1 : 0,
            subagentsAllowed: composed.subagentsAllowed ? 1 : 0,
            solidBackingAllowed: dbFlag(composed.solidBackingAllowed),
            composedSha256: composed.sha256,
            status,
            error,
            createdAt: at,
          });
          insertTurn.run({ id: turnId, runId, messageSha256: composed.sha256, at, status, error });

          if (!collected.ok) return;
          const relativePath = outputRelativePath(row.slug, row.version, runId, outputId);
          const outputSha = sha256(collected.html);
          insertOutput.run({
            id: outputId,
            runId,
            turnId,
            extraction: collected.extraction,
            warnings: JSON.stringify(collected.warnings),
            sha256: outputSha,
            bytes,
            path: relativePath,
            createdAt: at,
          });
          const meta: OutputMeta = {
            format: 1,
            outputId,
            runId,
            turnId,
            batchId,
            prompt: {
              slug: row.slug,
              version: row.version,
              label: versionLabel(row.slug, row.version),
              sha256: row.sha256,
            },
            composedSha256: composed.sha256,
            mode: composed.mode,
            webAllowed: composed.webAllowed,
            subagentsAllowed: composed.subagentsAllowed,
            solidBackingAllowed: composed.solidBackingAllowed,
            purpose: 'generate',
            target: {
              id: targetId,
              hostId: MANUAL_HOST_ID,
              accountId: null,
              providerInstanceId: null,
              harness: null,
              model: request.model,
              family: request.family,
            },
            turn: { ordinal: 0, kind: 'initial', requestedAt: at, completedAt: at },
            output: {
              round: 0,
              source: 'manual',
              extraction: collected.extraction,
              warnings: collected.warnings,
              sha256: outputSha,
              bytes,
              createdAt: at,
            },
            collectedVia: request.collectedVia,
          };
          // Last inside the transaction: a failed write rolls the rows back, and a failed commit removes
          // the files below.
          writtenDir = writeOutputFiles(dataDir, relativePath, collected.html, meta);
        })();
      } catch (err) {
        if (writtenDir) removeOutputDir(writtenDir);
        // Global settings that no longer hold together; the transaction stored nothing.
        if (err instanceof SettingsError) {
          throw new RunRequestError(
            err.statusCode,
            `${err.message} Fix them on the settings page, then submit the answer again.`,
          );
        }
        throw err;
      }

      if (!collected.ok) {
        return {
          status: 'failed',
          runId,
          error: collected.error,
          message: `${COLLECTION_FAILURE_MESSAGES[collected.error]} (Found: ${collected.detail}.)`,
        };
      }
      return { status: 'done', runId, outputId, warnings: collected.warnings };
    },
  };
}
