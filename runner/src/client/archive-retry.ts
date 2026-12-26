// The retry pass for run threads left "archive pending". Two paths leave a thread unarchived: a runner
// without `/mcp` (archive() in ./loop.ts), and the lease sweep, which ends a run on any host's claim and so
// has no adapter for the thread's host. Once `/mcp` works on a host, the runner there archives its own pending
// threads at its first healthy check and then every ARCHIVE_RETRY_EVERY_MS. It only archives: it never sends to a
// thread, unarchives one, removes a T3 project, or starts a run or a thread.
//
// Which threads are pending, and whether a retry's outcome may still be stored, is the server's to answer
// (`archivePending` and `settleArchive` in ./server.ts); which ones this runner tried lately stays here.
import type { T3CliAdapter } from '../t3cli/adapter.ts';
import type { RunnerServer } from './server.ts';

/** As often as the capability refresh: a pending thread costs nothing but sidebar space while it waits. */
export const ARCHIVE_RETRY_EVERY_MS = 10 * 60 * 1000;
/**
 * At most this many threads per pass. Each one costs a `thread show` and a `/mcp` call, and a thread T3 reports as
 * gone waits out the backoff first, so a long backlog must not keep the runner from its job queue for minutes.
 */
export const ARCHIVE_RETRY_PER_PASS = 10;

export interface ArchiveRetryResult {
  tried: number;
  archived: number;
  settled: number;
  pending: number;
}

export interface ArchiveRetryPassOptions {
  server: Pick<RunnerServer, 'archivePending' | 'settleArchive'>;
  adapter: T3CliAdapter;
  log: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void };
  now?: () => Date;
  everyMs?: number;
  perPass?: number;
  /**
   * Holds the run for this retry, or null while a slot of this runner works on it: that job archives the
   * thread itself, and a follow-up there unarchives and sends, so the pass leaves the run to the next pass. While
   * held, a slot that claims a follow-up of the run waits until the retry is stored. Returns the release.
   */
  hold?: (runId: string) => (() => void) | null;
}

export type ArchiveRetry = ReturnType<typeof createArchiveRetryPass>;

export function createArchiveRetryPass(options: ArchiveRetryPassOptions) {
  const { server, adapter, log } = options;
  const now = options.now ?? (() => new Date());
  const everyMs = options.everyMs ?? ARCHIVE_RETRY_EVERY_MS;
  const perPass = options.perPass ?? ARCHIVE_RETRY_PER_PASS;
  /** Run id → when this runner last tried it, so threads that keep failing do not starve the ones behind them. */
  const triedAt = new Map<string, number>();
  let lastPassAt: number | null = null;

  /** One pass over this host's pending threads, least recently tried first. Never throws for one thread. */
  async function pass(): Promise<ArchiveRetryResult> {
    const result: ArchiveRetryResult = { tried: 0, archived: 0, settled: 0, pending: 0 };
    lastPassAt = now().getTime();
    // Without /mcp every try would fail the same way, and the stored reason already says so.
    if (!adapter.canOrganize) return result;
    const rows = await server.archivePending();
    const live = new Set(rows.map((r) => r.runId));
    for (const id of triedAt.keys()) if (!live.has(id)) triedAt.delete(id);
    // A stable sort, so untried runs keep the oldest-first order of the server's list.
    const batch = [...rows]
      .sort((a, b) => (triedAt.get(a.runId) ?? -1) - (triedAt.get(b.runId) ?? -1))
      .slice(0, perPass);
    for (const row of batch) {
      const release = options.hold ? options.hold(row.runId) : () => undefined;
      if (!release) continue;
      triedAt.set(row.runId, now().getTime());
      result.tried++;
      let outcome;
      try {
        try {
          outcome = await adapter.retryArchive(row.threadId);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          outcome = {
            state: 'pending' as const,
            detail: `the retry failed (${message}); the next pass tries again`,
          };
        }
        await server.settleArchive(row.runId, outcome.state, outcome.detail);
      } finally {
        release();
      }
      result[outcome.state]++;
      if (outcome.state === 'pending') {
        log.warn(
          { runId: row.runId, threadId: row.threadId, ...outcome },
          'run thread still not archived',
        );
      } else {
        triedAt.delete(row.runId);
      }
    }
    if (result.tried) log.info({ hostId: adapter.hostId, ...result }, 'archive retry pass');
    return result;
  }

  return {
    pass,
    /** Runs a pass when none ran yet or the last one is `everyMs` old; null otherwise. */
    async maybePass(): Promise<ArchiveRetryResult | null> {
      if (lastPassAt !== null && now().getTime() - lastPassAt < everyMs) return null;
      return pass();
    },
  };
}
