// The FakeAdapter: a `RunLauncher` that keeps its threads in memory, answers with canned HTML
// once a configurable delay has passed, and reports the canned hosts of fake-capabilities.ts. For tests and for
// UI work without spending limits. Time comes from an injected clock, so tests decide when a turn is done.
import { ulid } from 'ulid';
import {
  runThreadTitle,
  type CollectedOutput,
  type HostId,
  type RunHandle,
  type RunJob,
  type RunLauncher,
  type TurnHandle,
  type TurnState,
  type TurnStatus,
} from '@artscii/shared/launcher';
import { FAKE_HOSTS, FAKE_OUTPUT_HTML, type FakeHost } from './fake-capabilities.ts';

export interface FakeAdapterOptions {
  /** How long a turn runs before `status` says it ended. Default 2 s. */
  delayMs?: number;
  /** What a finished turn ends as. Default `done`. */
  outcome?: Exclude<TurnState, 'running'>;
  html?: string;
  hosts?: Record<string, FakeHost>;
  now?: () => Date;
}

export interface FakeThread {
  threadId: string;
  threadLink: string;
  hostId: HostId;
  runId: string;
  title: string;
  model: string;
  turns: TurnHandle[];
}

export type FakeCall = { method: keyof RunLauncher; threadId?: string | null };

export interface FakeAdapter extends RunLauncher {
  /** Every call in order, so tests can check that `find` ran before `start`, and how often `start` ran. */
  readonly calls: FakeCall[];
  readonly threads: ReadonlyMap<string, FakeThread>;
  /**
   * The thread of a fake run whose first turn ended before the server restarted, rebuilt from what the run row
   * holds. Threads live in memory only, and `npm run dev` restarts the server on every file change, so a
   * follow-up on a fake run would otherwise fail after each edit. Keeps a thread that is still known.
   */
  adopt(thread: {
    threadId: string;
    threadLink: string | null;
    hostId: HostId;
    runId: string;
    model: string;
    /** The last turn stored for the run; the next follow-up gets the turn after it. */
    lastOrdinal: number;
  }): RunHandle;
}

export class FakeLauncherError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FakeLauncherError';
  }
}

export function createFakeAdapter(options: FakeAdapterOptions = {}): FakeAdapter {
  const delayMs = options.delayMs ?? 2000;
  const outcome = options.outcome ?? 'done';
  const html = options.html ?? FAKE_OUTPUT_HTML;
  const hosts = options.hosts ?? FAKE_HOSTS;
  const now = options.now ?? (() => new Date());
  const threads = new Map<string, FakeThread>();
  const calls: FakeCall[] = [];

  function host(hostId: HostId): FakeHost {
    const found = hosts[hostId];
    if (!found) throw new FakeLauncherError(`The fake adapter knows no host "${hostId}".`);
    return found;
  }

  function thread(h: RunHandle): FakeThread {
    const found = h.threadId === null ? undefined : threads.get(h.threadId);
    if (!found)
      throw new FakeLauncherError(`The fake adapter has no thread ${String(h.threadId)}.`);
    return found;
  }

  function handle(t: FakeThread): RunHandle {
    return {
      hostId: t.hostId,
      runId: t.runId,
      threadId: t.threadId,
      threadLink: t.threadLink,
      turn: t.turns.at(-1)!,
    };
  }

  function newTurn(ordinal: number): TurnHandle {
    return { ordinal, t3RunId: `fake-run:${ulid()}`, requestedAt: now().toISOString() };
  }

  return {
    calls,
    threads,

    async health(hostId) {
      calls.push({ method: 'health' });
      const h = hosts[hostId];
      const checkedAt = now().toISOString();
      if (!h) {
        return {
          hostId,
          ok: false,
          t3Version: null,
          checkedAt,
          problem: `No host "${hostId}" in the fake adapter.`,
        };
      }
      return { hostId, checkedAt, ...h.health };
    },

    async capabilities(hostId) {
      calls.push({ method: 'capabilities' });
      return host(hostId).capabilities.map((c) => ({ hostId, ...structuredClone(c) }));
    },

    async limits(hostId) {
      calls.push({ method: 'limits' });
      return host(hostId).limits.map((l) => ({ hostId, ...structuredClone(l) }));
    },

    async find(job: RunJob) {
      calls.push({ method: 'find', threadId: job.threadId });
      if (job.threadId !== null) {
        const t = threads.get(job.threadId);
        return t ? handle(t) : null;
      }
      const title = runThreadTitle(job.runId, job.prompt.slug, job.prompt.version);
      for (const t of threads.values()) {
        if (t.hostId === job.hostId && t.title === title) return handle(t);
      }
      return null;
    },

    async start(job: RunJob) {
      host(job.hostId);
      const threadId = `fake:${ulid()}`;
      const t: FakeThread = {
        threadId,
        threadLink: `fake://thread/${threadId}`,
        hostId: job.hostId,
        runId: job.runId,
        title: runThreadTitle(job.runId, job.prompt.slug, job.prompt.version),
        model: job.target.model,
        turns: [newTurn(0)],
      };
      threads.set(threadId, t);
      calls.push({ method: 'start', threadId });
      return handle(t);
    },

    adopt(a) {
      host(a.hostId);
      const known = threads.get(a.threadId);
      if (known) return handle(known);
      const t: FakeThread = {
        threadId: a.threadId,
        threadLink: a.threadLink ?? `fake://thread/${a.threadId}`,
        hostId: a.hostId,
        runId: a.runId,
        title: '',
        model: a.model,
        // Earlier turns as ended long ago; only their ordinals matter from here on.
        turns: Array.from({ length: a.lastOrdinal + 1 }, (_, ordinal) => ({
          ordinal,
          t3RunId: null,
          requestedAt: new Date(0).toISOString(),
        })),
      };
      threads.set(a.threadId, t);
      return handle(t);
    },

    async followUp(h) {
      calls.push({ method: 'followUp', threadId: h.threadId });
      const t = thread(h);
      const turn = newTurn(t.turns.length);
      t.turns.push(turn);
      return turn;
    },

    async status(h): Promise<TurnStatus> {
      calls.push({ method: 'status', threadId: h.threadId });
      const turn = thread(h).turns.at(-1)!;
      if (now().getTime() - Date.parse(turn.requestedAt) < delayMs) {
        return { state: 'running', t3Status: 'running', error: null };
      }
      if (outcome === 'done') return { state: 'done', t3Status: 'completed', error: null };
      if (outcome === 'needs-approval') {
        return { state: 'needs-approval', t3Status: 'running', error: 'pending approval' };
      }
      return { state: 'failed', t3Status: 'failed', error: 'the fake turn was set to fail' };
    },

    async collect(h, turn): Promise<CollectedOutput> {
      calls.push({ method: 'collect', threadId: h.threadId });
      const t = thread(h);
      if (!t.turns.some((x) => x.ordinal === turn.ordinal)) {
        throw new FakeLauncherError(`Thread ${t.threadId} has no turn ${turn.ordinal}.`);
      }
      return { ok: true, html, extraction: 'file', warnings: [], reportedModel: t.model };
    },
  };
}
