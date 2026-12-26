// The retry pass for "archive pending" run threads lives in the runner package
// (runner/src/client/archive-retry.ts), so the standalone runner runs it too. This wrapper runs it against the
// database directly, as the in-process runner does.
import type { T3CliAdapter } from '@artscii/runner/t3cli/adapter';
import { createArchiveRetryPass } from '@artscii/runner/client/archive-retry';
import type { Db } from '../db/database.ts';
import { archiveServer } from '../runner-api/service.ts';

export {
  ARCHIVE_RETRY_EVERY_MS,
  ARCHIVE_RETRY_PER_PASS,
  type ArchiveRetryResult,
} from '@artscii/runner/client/archive-retry';

export interface ArchiveRetryOptions {
  db: Db;
  adapter: T3CliAdapter;
  log: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void };
  now?: () => Date;
  everyMs?: number;
  perPass?: number;
  /** Holds a run for one retry, or null while a slot of the runner works on it. */
  hold?: (runId: string) => (() => void) | null;
}

export function createArchiveRetry(options: ArchiveRetryOptions) {
  const { db, ...rest } = options;
  return createArchiveRetryPass({ server: archiveServer(db, options.adapter.hostId), ...rest });
}
