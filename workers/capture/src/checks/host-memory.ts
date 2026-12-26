// The capture host's memory when a run's page crashed. A renderer that the host's own memory
// pressure killed reads exactly like a piece that crashed by itself, and `renders` fails it without a retry. A retry
// would not tell them apart either (a leaking piece in a small container is killed by the kernel too, every attempt), so the
// worker records what it can see instead and leaves the call to the user: the kernel's OOM kills in this cgroup during the
// run (Linux cgroup v2, which Docker uses) and the free memory right after.
import { readFileSync } from 'node:fs';
import { freemem, totalmem } from 'node:os';

/** cgroup v2's counters for the cgroup this process runs in (a container sees its own). */
const MEMORY_EVENTS = '/sys/fs/cgroup/memory.events';

export interface HostMemory {
  /** OOM kills in this cgroup between the start of the run and the crash; null where the counter cannot be read. */
  oomKills: number | null;
  freeMb: number;
  totalMb: number;
}

/** The cgroup's OOM kill count so far, or null (not Linux, cgroup v1, no access). */
export function oomKillCount(path: string = MEMORY_EVENTS): number | null {
  try {
    const m = /^oom_kill (\d+)$/m.exec(readFileSync(path, 'utf8'));
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

/** The host's memory now, with the OOM kills since `oomKillsBefore` (from `oomKillCount` at the start of the run). */
export function hostMemorySince(
  oomKillsBefore: number | null,
  path: string = MEMORY_EVENTS,
): HostMemory {
  const now = oomKillCount(path);
  const mb = (bytes: number) => Math.round(bytes / 2 ** 20);
  return {
    oomKills: now === null || oomKillsBefore === null ? null : Math.max(0, now - oomKillsBefore),
    freeMb: mb(freemem()),
    totalMb: mb(totalmem()),
  };
}

/** For the details of the check a crash fails: what the host numbers mean and what to do about a doubtful crash. */
export const HOST_CRASH_NOTE =
  "A renderer killed by the capture host's memory pressure looks the same: host.oomKills above 0 means the kernel " +
  'killed a process of the capture host during the run. POST /api/outputs/:id/checks/rerun runs the checks again.';
