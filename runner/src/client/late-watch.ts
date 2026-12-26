// The late watch: a run's first turn that the runner abandoned past its timeout may still finish in T3. Without
// `/mcp` nothing interrupts it, and on 2026-12-03 a turn completed two minutes after the 30 min timeout with its
// index.html written, which ArtSCII never looked at again. So the host loop keeps looking at such threads for a
// grace period, and when T3 reports the abandoned turn completed it collects the run folder by the usual rules and
// hands the answer to the server, which stores it on the abandoned turn and marks it as finished late.
//
// Like the archive retry pass it runs on the host loop, never in a claim slot, so a watched thread never keeps a
// job waiting. It only reads threads: it never sends, interrupts, unarchives or starts anything.
//
// Which runs to watch comes from the runner's state files: the first pass reads them all, so after an update or a
// restart the runner also looks once at runs it abandoned before; later
// passes add the runs a slot abandons. A run the watch is done with is marked in its state file and never looked at
// again.
import type { RunHandle } from '@artscii/shared/launcher';
import type { T3CliAdapter } from '../t3cli/adapter.ts';
import type { RunnerServer } from './server.ts';

/** A turn still running two hours after its timeout is not coming back. */
export const LATE_GRACE_MS = 2 * 60 * 60 * 1000;
/** Each look is one `thread show`; a minute is close enough for a turn that already ran past its timeout. */
export const LATE_WATCH_EVERY_MS = 60 * 1000;
/** At most this many threads per pass, so a backlog after an update does not hold up the host loop. */
export const LATE_WATCH_PER_PASS = 5;

export interface LateWatchResult {
  looked: number;
  /** Answers the server stored (an output, or a collection failure on the turn). */
  collected: number;
  /** Runs the watch is done with otherwise: ended in T3, past the grace period, or refused by the server. */
  settled: number;
}

export interface LateWatchOptions {
  server: Pick<RunnerServer, 'deliverLate'>;
  adapter: T3CliAdapter;
  log: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void };
  now?: () => Date;
  everyMs?: number;
  perPass?: number;
  graceMs?: number;
  /** Holds the run for one look, or null while a slot of this runner works on it; see the archive retry pass. */
  hold?: (runId: string) => (() => void) | null;
}

export type LateWatch = ReturnType<typeof createLateWatch>;

export function createLateWatch(options: LateWatchOptions) {
  const { server, adapter, log } = options;
  const now = options.now ?? (() => new Date());
  const everyMs = options.everyMs ?? LATE_WATCH_EVERY_MS;
  const perPass = options.perPass ?? LATE_WATCH_PER_PASS;
  const graceMs = options.graceMs ?? LATE_GRACE_MS;
  /** Null until the first pass has read the state files. */
  let watched: Set<string> | null = null;
  /** Run id → when this runner last looked, so the threads at the back of a backlog get their turn. */
  const lookedAt = new Map<string, number>();
  let lastPassAt: number | null = null;

  function done(runId: string): void {
    watched?.delete(runId);
    lookedAt.delete(runId);
  }

  /** Collects a turn T3 reports completed and hands it over; throws when it is worth another try later. */
  async function collectAndDeliver(
    runId: string,
    handle: RunHandle,
    note: string | null,
  ): Promise<'stored' | 'refused'> {
    let collected = await adapter.collect(handle, handle.turn);
    // A later message on the thread that left the answer alone is said with the output, among its warnings (the
    // output page shows them); the wire and the tables stay as they are.
    if (note && collected.ok) collected = { ...collected, warnings: [...collected.warnings, note] };
    const metrics = adapter.turnMetrics(runId, handle.turn.ordinal);
    const answer = await server.deliverLate(handle, collected, metrics);
    if ('refused' in answer) {
      adapter.settleLate(runId, 'refused', answer.refused);
      log.warn({ runId, reason: answer.refused }, 'the server refused a late answer');
      return 'refused';
    }
    adapter.settleLate(runId, collected.ok ? 'collected' : 'failed', null);
    log.info(
      {
        runId,
        threadId: handle.threadId,
        stored: answer.stored,
        ok: collected.ok,
        laterTurn: note,
      },
      'collected the answer of a turn that finished after its timeout',
    );
    return 'stored';
  }

  /** One pass, least recently looked at first. Never throws for one run. */
  async function pass(): Promise<LateWatchResult> {
    const result: LateWatchResult = { looked: 0, collected: 0, settled: 0 };
    lastPassAt = now().getTime();
    watched ??= new Set(adapter.lateCandidates());
    const batch = [...watched]
      .sort((a, b) => (lookedAt.get(a) ?? -1) - (lookedAt.get(b) ?? -1))
      .slice(0, perPass);
    for (const runId of batch) {
      const release = options.hold ? options.hold(runId) : () => undefined;
      if (!release) continue;
      lookedAt.set(runId, now().getTime());
      result.looked++;
      try {
        const check = await adapter.lateCheck(runId, graceMs);
        if (check.state === 'settled') {
          done(runId);
          result.settled++;
          log.info({ runId, outcome: check.outcome, detail: check.detail }, 'late watch over');
        } else if (check.state === 'done') {
          const stored = await collectAndDeliver(runId, check.handle, check.note);
          done(runId);
          if (stored === 'stored') result.collected++;
          else result.settled++;
        } else if (check.state === 'unknown') {
          log.warn({ runId, detail: check.detail }, 'late watch could not read the thread');
        }
      } catch (err) {
        // A collection or delivery that threw (the server down, say): the thread stays completed, so a later
        // pass collects it again, whatever the grace period says.
        log.warn({ err, runId }, 'late collection failed; the next pass tries again');
      } finally {
        release();
      }
    }
    if (result.looked) log.info({ hostId: adapter.hostId, ...result }, 'late watch pass');
    return result;
  }

  return {
    pass,
    /** Runs a pass when none ran yet or the last one is `everyMs` old; null otherwise. */
    async maybePass(): Promise<LateWatchResult | null> {
      if (lastPassAt !== null && now().getTime() - lastPassAt < everyMs) return null;
      return pass();
    },
    /** A slot abandoned this run's first turn: look at its thread from the next pass on. */
    watch(runId: string): void {
      // Before the first pass the state files are read anyway, and this run's is among them.
      watched?.add(runId);
    },
    /** The runs being watched, for tests and logs; null before the first pass. */
    watching: (): string[] | null => (watched ? [...watched] : null),
  };
}
