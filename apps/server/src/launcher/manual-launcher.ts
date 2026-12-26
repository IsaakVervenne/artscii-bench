// The ManualAdapter behind the `RunLauncher` interface. A manual run starts on the "New manual run" page:
// the user copies the prompt, and the run exists only once the answer is submitted (`createManualAdapter().submit`).
// So `start` and `followUp` refuse with what to do instead, while `find`, `status` and `collect` read a submitted
// run from its turn and output rows. That lets the orchestrator hold every host's adapter as one `RunLauncher`.
import { readFile } from 'node:fs/promises';
import {
  type CollectedOutput,
  type HostHealth,
  type RunHandle,
  type RunJob,
  type RunLauncher,
  type TurnStatus,
} from '@artscii/shared/launcher';
import { MANUAL_HOST_ID, type Extraction } from '@artscii/shared/runs';
import type { Db } from '../db/database.ts';
import { resolveOutputPath } from '../outputs/storage.ts';

export class ManualLaunchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManualLaunchError';
  }
}

export interface ManualLauncherOptions {
  db: Db;
  dataDir: string;
  now?: () => Date;
}

const START_REFUSED =
  'Manual runs are not launched from here. Open "New manual run", copy the prompt into the model, and paste ' +
  'or upload its answer.';

export function createManualLauncher(options: ManualLauncherOptions): RunLauncher {
  const { db, dataDir } = options;
  const now = options.now ?? (() => new Date());

  // Turn and output rows only: a manual run's first turn mirrors the run's status, and these tables need no
  // countedRun (the launcher reads one run by id and counts nothing).
  const firstTurn = db.prepare<
    [string],
    { status: string; error: string | null; requested_at: string }
  >('SELECT status, error, requested_at FROM turn WHERE run_id = ? AND ordinal = 0');
  const firstOutput = db.prepare<
    [string],
    { path: string; extraction: string; warnings_json: string }
  >('SELECT path, extraction, warnings_json FROM output WHERE run_id = ? AND round = 0');

  function onManualHost(hostId: string): void {
    if (hostId !== MANUAL_HOST_ID) {
      throw new ManualLaunchError(
        `The manual launcher serves only the "${MANUAL_HOST_ID}" host, not "${hostId}".`,
      );
    }
  }

  return {
    async health(hostId): Promise<HostHealth> {
      onManualHost(hostId);
      return { hostId, ok: true, t3Version: null, checkedAt: now().toISOString(), problem: null };
    },

    // Manual targets are named by the user per run; there is nothing to report ahead of time.
    async capabilities(hostId) {
      onManualHost(hostId);
      return [];
    },

    async limits(hostId) {
      onManualHost(hostId);
      return [];
    },

    async find(job: RunJob) {
      onManualHost(job.hostId);
      const turn = firstTurn.get(job.runId);
      if (!turn) return null;
      return {
        hostId: MANUAL_HOST_ID,
        runId: job.runId,
        threadId: null,
        threadLink: null,
        turn: { ordinal: 0, t3RunId: null, requestedAt: turn.requested_at },
      };
    },

    async start() {
      throw new ManualLaunchError(START_REFUSED);
    },

    async followUp() {
      throw new ManualLaunchError(
        'Manual runs take no follow-ups. Start a new manual run with the new prompt.',
      );
    },

    async status(h: RunHandle): Promise<TurnStatus> {
      const turn = firstTurn.get(h.runId);
      if (!turn) throw new ManualLaunchError(`No manual run ${h.runId}.`);
      // A manual turn is recorded only when the answer arrives, so it is either done or failed.
      return turn.status === 'done'
        ? { state: 'done', t3Status: null, error: null }
        : { state: 'failed', t3Status: null, error: turn.error };
    },

    async collect(h: RunHandle): Promise<CollectedOutput> {
      const output = firstOutput.get(h.runId);
      if (!output) {
        const turn = firstTurn.get(h.runId);
        const error = turn?.error === 'truncated' ? 'truncated' : 'no-html';
        return { ok: false, error, detail: `manual run ${h.runId} stored no output` };
      }
      const file = resolveOutputPath(dataDir, output.path);
      if (!file)
        throw new ManualLaunchError(`Output path ${output.path} is outside DATA_DIR/outputs.`);
      return {
        ok: true,
        html: await readFile(file, 'utf8'),
        extraction: output.extraction as Extraction,
        warnings: JSON.parse(output.warnings_json) as string[],
        reportedModel: null,
      };
    },
  };
}
