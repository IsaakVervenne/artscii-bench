// The T3CliAdapter inside the server process (ADR 0001: during development the runner runs in the
// server, so `npm run dev` is enough). The loop itself lives in the runner package
// (runner/src/client/loop.ts) and the standalone runner runs the same loop against the server's HTTP API; here it
// talks to the runner service directly (runner-api/service.ts, ADR 0013). Off unless ARTSCII_T3_RUNNER=1, because
// every check runs `t3` on this machine.
import type { T3CliAdapter } from '@artscii/runner/t3cli/adapter';
import { createRunnerLoop, type Log } from '@artscii/runner/client/loop';
import type { JobQueue } from '../jobs/queue.ts';
import { createRunnerService } from '../runner-api/service.ts';
import type { T3DeliveryOptions } from '../runner-api/store.ts';

export { buildT3CliAdapter } from '@artscii/runner/client/adapter';
export { loadRunnerConfig } from '@artscii/runner/t3cli/config';
export {
  CAPABILITIES_EVERY_MS,
  DEFAULT_RUNNER_SLOTS,
  RUNNER_IDLE_MS,
  type Log,
  type TickResult,
} from '@artscii/runner/client/loop';
export {
  createT3Delivery,
  recordHostHealth,
  seedTargets,
  type T3DeliveryOptions,
} from '../runner-api/store.ts';

type Env = Record<string, string | undefined>;

export function t3RunnerEnabled(env: Env = process.env): boolean {
  return /^(1|true|on|yes)$/i.test(env.ARTSCII_T3_RUNNER?.trim() ?? '');
}

export interface T3RunnerOptions extends T3DeliveryOptions {
  queue: JobQueue;
  adapter: T3CliAdapter;
  workerId?: string;
  log: Log;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  heartbeatMs?: number;
  /** How often the host's limit readings are stored for the gate. Default every minute. */
  limitsEveryMs?: number;
  /** How often the runner retries archiving its host's "archive pending" threads. Default 10 minutes. */
  archiveRetryEveryMs?: number;
  /** How often the late watch looks at abandoned turns' threads, and for how long. Default 1 min and 2 h. */
  lateWatchEveryMs?: number;
  lateGraceMs?: number;
  /** Signs judge input URLs (ADR 0019), the same key the runner routes use. */
  judgeInputKey?: Buffer;
  /** How many turns the runner drives at once, from ARTSCII_RUNNER_SLOTS. Default DEFAULT_RUNNER_SLOTS. */
  slots?: number;
  /** How long an idle slot waits before it claims again, in real time; tests shorten it. */
  idleMs?: number;
}

/** The runner loop for this machine's T3, writing through the runner service without HTTP or a token. */
export function createT3Runner(options: T3RunnerOptions) {
  const { adapter } = options;
  const service = createRunnerService({
    db: options.db,
    queue: options.queue,
    dataDir: options.dataDir,
    maxOutputBytes: options.maxOutputBytes,
    ...(options.now ? { now: options.now } : {}),
    ...(options.judgeInputKey ? { judgeInputKey: options.judgeInputKey } : {}),
  });
  return createRunnerLoop({
    server: service.forHost(adapter.hostId),
    adapter,
    // Each slot claims as `<this>:slot<N>` (slotWorkerId), which the run board shows as "Claimed by".
    workerId: options.workerId ?? `in-process:${adapter.hostId}`,
    log: options.log,
    ...(options.now ? { now: options.now } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
    ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
    ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
    ...(options.limitsEveryMs === undefined ? {} : { limitsEveryMs: options.limitsEveryMs }),
    ...(options.archiveRetryEveryMs === undefined
      ? {}
      : { archiveRetryEveryMs: options.archiveRetryEveryMs }),
    ...(options.lateWatchEveryMs === undefined
      ? {}
      : { lateWatchEveryMs: options.lateWatchEveryMs }),
    ...(options.lateGraceMs === undefined ? {} : { lateGraceMs: options.lateGraceMs }),
    ...(options.slots === undefined ? {} : { slots: options.slots }),
    ...(options.idleMs === undefined ? {} : { idleMs: options.idleMs }),
  });
}
