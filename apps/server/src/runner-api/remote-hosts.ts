// The hosts whose runner runs on its own, as the launch dialog sees them. The server cannot ask such a
// host anything: only the runner connects. So the directory gets a launcher per host that
// answers from what that runner last reported: its health before each claim, and its capabilities every ten
// minutes. A runner that has not been heard from for a while reads as offline.
import type { HostHealth, HostId, TargetCapability } from '@artscii/shared/launcher';
import { JOB_LEASE_MS } from '@artscii/shared/launcher';
import type { Db } from '../db/database.ts';
import type { LauncherDirectory } from '../batches/directory.ts';

/**
 * Silence longer than a job lease means the runner is gone: an idle runner says hello at least every 30 s
 * (one long poll), and a busy one renews its lease every 30 s.
 */
export const RUNNER_SILENT_MS = JOB_LEASE_MS;

export interface RemoteHostsOptions {
  db: Db;
  directory: LauncherDirectory;
  now?: () => Date;
}

interface Seen {
  health: HostHealth | null;
  capabilities: TargetCapability[] | null;
  contactAt: number | null;
}

export function createRemoteHosts(options: RemoteHostsOptions) {
  const { db, directory } = options;
  const now = options.now ?? (() => new Date());
  const hosts = new Map<HostId, Seen>();

  function ensure(hostId: HostId): Seen | null {
    const known = hosts.get(hostId);
    if (known) return known;
    // A host the server drives itself (the in-process runner, the fake hosts) keeps its own launcher.
    if (directory.has(hostId)) return null;
    const seen: Seen = { health: null, capabilities: null, contactAt: null };
    hosts.set(hostId, seen);
    directory.register(hostId, {
      async health(): Promise<HostHealth> {
        const at = now();
        if (seen.contactAt === null || at.getTime() - seen.contactAt > RUNNER_SILENT_MS) {
          const since =
            seen.contactAt === null
              ? 'since the server started'
              : `since ${new Date(seen.contactAt).toISOString()}`;
          return {
            hostId,
            ok: false,
            t3Version: seen.health?.t3Version ?? null,
            checkedAt: at.toISOString(),
            problem:
              `The runner on ${hostId} has not reported ${since}. Check that its service runs there ` +
              '(systemctl --user status artscii-runner, or the start script on Windows) and reaches the server.',
          };
        }
        // A runner busy with a job when the server restarted renews its lease but reports health only after the
        // job, so contact can be fresh while no health is known yet.
        if (seen.health === null) {
          return {
            hostId,
            ok: false,
            t3Version: null,
            checkedAt: at.toISOString(),
            problem:
              `The runner on ${hostId} is working on a job and has not reported its health since the server ` +
              'started; it does after this job.',
          };
        }
        return seen.health;
      },
      async capabilities(): Promise<TargetCapability[]> {
        if (seen.capabilities) return seen.capabilities;
        throw new Error(`the runner on ${hostId} has not reported its capabilities yet`);
      },
    });
    return seen;
  }

  return {
    /**
     * Lists every host with a live runner token, so the dialog shows it (offline) before its runner first
     * reports. Call it once at start, after the server's own launchers are registered.
     */
    registerKnown(): void {
      const rows = db
        .prepare<[], { host_id: string }>(
          `SELECT DISTINCT host_id FROM auth_token
           WHERE kind = 'runner' AND revoked_at IS NULL AND host_id IS NOT NULL ORDER BY host_id`,
        )
        .all();
      for (const row of rows) ensure(row.host_id);
    },
    noteHealth(hostId: HostId, health: HostHealth): void {
      const seen = ensure(hostId);
      if (!seen) return;
      seen.health = health;
      seen.contactAt = now().getTime();
    },
    noteCapabilities(hostId: HostId, capabilities: TargetCapability[]): void {
      const seen = ensure(hostId);
      if (!seen) return;
      seen.capabilities = capabilities;
      seen.contactAt = now().getTime();
    },
    noteContact(hostId: HostId): void {
      const seen = ensure(hostId);
      if (seen) seen.contactAt = now().getTime();
    },
    has: (hostId: HostId) => hosts.has(hostId),
  };
}

export type RemoteHosts = ReturnType<typeof createRemoteHosts>;
