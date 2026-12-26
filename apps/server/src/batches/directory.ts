// Which `RunLauncher` drives which host, and what each host can run. The launch dialog reads hosts and their
// capabilities from here; the fake runner and the in-process T3 runner register their adapter here, and a
// standalone runner's host answers from what that runner last reported (runner-api/remote-hosts.ts).
//
// Health and capabilities are cached briefly: a real health check runs `t3 thread list` with a 10 s timeout,
// and the dialog asks for a preview on every change.
import type { HostHealth, HostId, RunLauncher, TargetCapability } from '@artscii/shared/launcher';
import type { LaunchHost, LaunchInstance } from '@artscii/shared/batches';
import type { AccountLimitView } from '@artscii/shared/limits';
import { FAKE_HOST_PREFIX } from '@artscii/shared/runs';
import type { Db } from '../db/database.ts';
import { recordHostHealth } from '../runner-api/store.ts';

export const HEALTH_CACHE_MS = 30_000;
export const CAPABILITIES_CACHE_MS = 60_000;

export interface HostReport {
  health: HostHealth;
  capabilities: TargetCapability[];
  /** The capabilities as the dialog shows them, with each instance's account label read now. */
  instances: LaunchInstance[];
  /** Set when the capabilities could not be read; the host then offers no targets. */
  capabilitiesProblem: string | null;
}

/** What the directory asks a host: a full `RunLauncher`, or a standalone runner's last report (runner-api/remote-hosts.ts). */
export type HostLauncher = Pick<RunLauncher, 'health' | 'capabilities'>;

export interface LauncherDirectory {
  register(hostId: HostId, launcher: HostLauncher): void;
  hostIds(): HostId[];
  has(hostId: HostId): boolean;
  /** Health and capabilities of one registered host, from the cache when fresh. */
  report(hostId: HostId): Promise<HostReport>;
  /** Every registered host, as the launch dialog shows it. */
  launchHosts(): Promise<LaunchHost[]>;
  /** The last health problem seen for a host, for the run board; null when fine or never checked. */
  lastProblem(hostId: HostId): string | null;
  /** Records a health result a runner obtained itself, so the board and dialog do not check again. */
  noteHealth(health: HostHealth): void;
}

export interface DirectoryOptions {
  db: Db;
  now?: () => Date;
  /** The account's limit state for an instance (limits/gate.ts); without it instances show no state. */
  limitFor?: (
    hostId: HostId,
    providerInstanceId: string,
    accountKey: string | null,
  ) => AccountLimitView | null;
}

/** The account behind an instance as the launch dialog shows it: its label and whether it may take new work. */
export interface InstanceAccount {
  label: string;
  /** False when the user marked the account "not used" (ADR 0024). */
  usable: boolean;
}

/**
 * The account of an instance: the `account` row for its account key, so judge panel members match the names the user
 * gave accounts (renameable) and a "not used" mark holds on every host that reports the account. An
 * account nobody named yet keeps its `?` placeholder, which no settings label can match. The fake hosts' canned
 * accounts have no rows (their keys are not hashes), so they keep the labels from the canned report and stay
 * usable; on a real host an instance without a row reads as unnamed, so a cache display name can never pass for
 * one of the user's labels.
 */
export function instanceAccount(
  db: Db,
  hostId: string,
  capability: TargetCapability,
): InstanceAccount {
  if (capability.accountKey) {
    const row = db
      .prepare<[string], { label: string; usable: number }>(
        'SELECT label, usable FROM account WHERE key_hash = ?',
      )
      .get(capability.accountKey);
    if (row) return { label: row.label, usable: row.usable === 1 };
  }
  if (hostId.startsWith(FAKE_HOST_PREFIX)) return { label: capability.label.trim(), usable: true };
  return { label: `? ${capability.providerInstanceId} on ${hostId}`, usable: true };
}

export function toLaunchInstance(
  capability: TargetCapability,
  account: InstanceAccount = { label: capability.label.trim(), usable: true },
  limit: AccountLimitView | null = null,
): LaunchInstance {
  return {
    limit,
    providerInstanceId: capability.providerInstanceId,
    harness: capability.harness,
    authKind: capability.authKind,
    accountLabel: account.label,
    accountUsable: account.usable,
    models: capability.models,
    refusedModels: capability.refusedModels,
    options: capability.options,
  };
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function createLauncherDirectory(options: DirectoryOptions): LauncherDirectory {
  const { db } = options;
  const now = options.now ?? (() => new Date());
  const launchers = new Map<HostId, HostLauncher>();
  const health = new Map<HostId, { at: number; value: HostHealth }>();
  const capabilities = new Map<
    HostId,
    { at: number; value: TargetCapability[]; problem: string | null }
  >();

  function launcher(hostId: HostId): HostLauncher {
    const found = launchers.get(hostId);
    if (!found) throw new Error(`No launcher is registered for host "${hostId}".`);
    return found;
  }

  async function healthOf(hostId: HostId): Promise<HostHealth> {
    const cached = health.get(hostId);
    if (cached && now().getTime() - cached.at < HEALTH_CACHE_MS) return cached.value;
    let value: HostHealth;
    try {
      value = await launcher(hostId).health(hostId);
    } catch (err) {
      value = {
        hostId,
        ok: false,
        t3Version: null,
        checkedAt: now().toISOString(),
        problem: `The health check failed: ${errorText(err)}`,
      };
    }
    directory.noteHealth(value);
    return value;
  }

  async function capabilitiesOf(
    hostId: HostId,
  ): Promise<{ value: TargetCapability[]; problem: string | null }> {
    const cached = capabilities.get(hostId);
    if (cached && now().getTime() - cached.at < CAPABILITIES_CACHE_MS) return cached;
    let entry: { at: number; value: TargetCapability[]; problem: string | null };
    try {
      entry = {
        at: now().getTime(),
        value: await launcher(hostId).capabilities(hostId),
        problem: null,
      };
    } catch (err) {
      // Not cached, so the next preview tries again.
      return {
        value: [],
        problem: `The capabilities of ${hostId} could not be read (${errorText(err)}). Check the runner there.`,
      };
    }
    capabilities.set(hostId, entry);
    return entry;
  }

  const directory: LauncherDirectory = {
    register(hostId, l) {
      launchers.set(hostId, l);
      health.delete(hostId);
      capabilities.delete(hostId);
      // A row now, so settings can name the host before its first health check.
      db.prepare(
        `INSERT INTO host (id, name, kind, created_at) VALUES (?, ?, 't3', ?) ON CONFLICT (id) DO NOTHING`,
      ).run(hostId, hostId, now().toISOString());
    },

    hostIds: () => [...launchers.keys()].sort(),

    has: (hostId) => launchers.has(hostId),

    async report(hostId) {
      const [h, caps] = await Promise.all([healthOf(hostId), capabilitiesOf(hostId)]);
      return {
        health: h,
        capabilities: caps.value,
        instances: caps.value.map((c) =>
          toLaunchInstance(
            c,
            instanceAccount(db, hostId, c),
            options.limitFor?.(hostId, c.providerInstanceId, c.accountKey) ?? null,
          ),
        ),
        capabilitiesProblem: caps.problem,
      };
    },

    async launchHosts() {
      return Promise.all(
        directory.hostIds().map(async (id): Promise<LaunchHost> => {
          const r = await directory.report(id);
          return {
            id,
            online: r.health.ok,
            t3Version: r.health.t3Version,
            checkedAt: r.health.checkedAt,
            problem: r.health.problem ?? r.capabilitiesProblem,
            instances: r.instances,
          };
        }),
      );
    },

    lastProblem(hostId) {
      const h = health.get(hostId)?.value;
      return h && !h.ok ? h.problem : null;
    },

    noteHealth(value) {
      health.set(value.hostId, { at: now().getTime(), value });
      recordHostHealth(db, value);
    },
  };
  return directory;
}
