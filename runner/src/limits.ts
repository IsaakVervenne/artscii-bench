// Reports a host's limit readings every minute, independent of the job loop: a run job
// holds the runner's loop for up to its timeout, and the gate needs fresh readings meanwhile. Only the fields
// of LIMIT_FIELDS leave the runner, copied into fresh objects, so nothing else from the T3 caches travels along.
import type { AccountLimit, HostId, LimitWindow } from '@artscii/shared/launcher';

export const LIMIT_REPORT_MS = 60 * 1000;

export interface LimitReporterOptions {
  hostIds: () => readonly HostId[];
  /** Reads the readings of one host, e.g. `RunLauncher.limits`. */
  read: (hostId: HostId) => Promise<AccountLimit[]>;
  /** Stores or sends them. */
  deliver: (hostId: HostId, limits: AccountLimit[]) => void | Promise<void>;
  everyMs?: number;
  log?: { warn(obj: object, msg: string): void };
}

export interface LimitReporter {
  /** One report of every host now. A host whose read fails is skipped and logged; the others still report. */
  reportNow(): Promise<{ reported: HostId[]; failed: HostId[] }>;
  start(): void;
  stop(): void;
}

const copyWindow = (w: LimitWindow | null): LimitWindow | null =>
  w === null ? null : { usedPercent: Number(w.usedPercent), resetsAt: w.resetsAt ?? null };

/** A copy with exactly the whitelisted fields (LIMIT_FIELDS in caches/capabilities.ts). */
export function limitFields(l: AccountLimit): AccountLimit {
  return {
    hostId: l.hostId,
    accountKey: l.accountKey,
    providerInstanceIds: [...l.providerInstanceIds],
    checkedAt: l.checkedAt ?? null,
    fiveHour: copyWindow(l.fiveHour),
    week: copyWindow(l.week),
    unavailable: l.unavailable ?? null,
  };
}

export function createLimitReporter(options: LimitReporterOptions): LimitReporter {
  const everyMs = options.everyMs ?? LIMIT_REPORT_MS;
  let timer: NodeJS.Timeout | undefined;
  let running = false;

  async function reportNow() {
    const reported: HostId[] = [];
    const failed: HostId[] = [];
    for (const hostId of options.hostIds()) {
      try {
        const limits = (await options.read(hostId)).map(limitFields);
        await options.deliver(hostId, limits);
        reported.push(hostId);
      } catch (err) {
        failed.push(hostId);
        options.log?.warn(
          { err, hostId },
          'limit readings not reported; the gate uses the last ones',
        );
      }
    }
    return { reported, failed };
  }

  async function tick() {
    // A slow read (a cache on a network disk) must not stack reports on top of each other.
    if (running) return;
    running = true;
    try {
      await reportNow();
    } finally {
      running = false;
    }
  }

  return {
    reportNow,
    start() {
      if (timer) return;
      void tick();
      timer = setInterval(() => void tick(), everyMs);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}
