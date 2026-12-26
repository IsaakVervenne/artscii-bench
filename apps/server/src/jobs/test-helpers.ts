import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RunJobPayload } from '@artscii/shared/launcher';
import { openDatabase, openMemoryDatabase, type Db } from '../db/database.ts';
import { runMigrations } from '../db/migrate.ts';

/**
 * A migrated database and a throwaway DATA_DIR, for tests. The database is in memory unless `file` is set: a file
 * database syncs to disk, and on a busy disk that alone can take a test past its timeout. Set `file`
 * only for a test that opens a second connection to it (from DATA_DIR) or otherwise needs the file.
 */
export function migratedTestDb(
  prefix = 'artscii-jobs-',
  options: { file?: boolean } = {},
): {
  db: Db;
  dataDir: string;
  cleanup: () => void;
} {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), prefix));
  const db = options.file ? openDatabase(dataDir) : openMemoryDatabase();
  runMigrations(db);
  return {
    db,
    dataDir,
    cleanup: () => {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** A valid run job payload; tests override what they look at. */
export function runPayload(overrides: Partial<RunJobPayload> = {}): RunJobPayload {
  return {
    runId: '01JRUN0000000000000000000A',
    hostId: 'notebook',
    prompt: { slug: 'tulip-bloom', version: 1 },
    mode: 'agentic',
    message: 'Make a tulip.',
    target: {
      providerInstanceId: 'claudeAgent',
      model: 'claude-opus-5-5',
      options: { effort: 'high' },
    },
    threadId: null,
    threadLink: null,
    ...overrides,
  };
}
