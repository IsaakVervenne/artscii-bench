// The capture worker's health for a container healthcheck (ADR 0020). "The process runs" says little: a
// worker whose Chromium will not start, or that cannot reach the API, keeps running and retrying. So the claim loop
// writes a small file each time it gets through a turn (a claim answered, Chromium up) or a job heartbeat goes
// through, and each time a turn fails. `src/healthcheck.ts` reads it.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const HEALTH_FILE_NAME = 'worker-health.json';

export interface WorkerHealth {
  /** When the loop last wrote this, as an ISO time. */
  at: string;
  /** True after a turn that reached the API and Chromium, or a job heartbeat that went through. */
  ok: boolean;
  /** Why the last turn failed; the error message, never a token or a URL with a signature. */
  problem?: string;
}

/**
 * How old a healthy report may be. A turn ends at least every poll interval while idle, a running job heartbeats
 * every 30 s (JOB_HEARTBEAT_MS), and a failing loop backs off at most 30 s, so two minutes or four polls, whichever
 * is longer, means the loop is stuck.
 */
export function staleAfterMs(pollMs: number): number {
  return Math.max(120_000, pollMs * 4);
}

/** Writes the report through a rename, so the healthcheck never reads half a file. */
export function writeHealth(file: string, health: WorkerHealth): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const partial = `${file}.${process.pid}.tmp`;
  writeFileSync(partial, JSON.stringify(health));
  renameSync(partial, file);
}

export interface HealthVerdict {
  healthy: boolean;
  reason: string;
}

/** Judges a report: healthy only when the last turn went through and is recent. */
export function judgeHealth(raw: string | null, now: number, staleMs: number): HealthVerdict {
  if (raw === null)
    return { healthy: false, reason: 'no health file yet: the worker has not finished a turn' };
  let health: Partial<WorkerHealth>;
  try {
    health = JSON.parse(raw) as Partial<WorkerHealth>;
  } catch {
    return { healthy: false, reason: 'the health file is not JSON' };
  }
  const at = typeof health.at === 'string' ? Date.parse(health.at) : Number.NaN;
  if (!Number.isFinite(at)) return { healthy: false, reason: 'the health file has no time' };
  const age = now - at;
  if (health.ok !== true) {
    return {
      healthy: false,
      reason: `the last turn failed: ${health.problem ?? 'no reason given'}`,
    };
  }
  if (age > staleMs) {
    return {
      healthy: false,
      reason: `no turn for ${Math.round(age / 1000)} s (limit ${Math.round(staleMs / 1000)} s)`,
    };
  }
  return { healthy: true, reason: `last turn ${Math.max(0, Math.round(age / 1000))} s ago` };
}

/** Reads the report; null when there is none yet. */
export function readHealth(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}
