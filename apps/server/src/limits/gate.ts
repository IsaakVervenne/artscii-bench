// The limit gate: whether a queued turn job may start now, and if not, why. It works per
// account across hosts: the same subscription can sit on two hosts under different instance ids, so a run on one
// host counts against the account's max_parallel on the other too.
//
// The queue asks the gate inside its claim transaction (jobs/queue.ts), so two runners claiming at once cannot
// both take the account's last slot. The run board and the launch dialog ask the same gate, so they say what the
// queue will do.
//
// The counts read the `job` table, never filtered through `run`: a run flagged as entered by mistake still spent
// the limit it spent, and only jobs say what is running or started (manual runs have no jobs). Every kind in
// TURN_JOB_KINDS counts, since each starts a turn; `run` is joined only to place a job whose payload names no
// target (prepareJobQueries).
import {
  DEFAULT_MAX_PARALLEL,
  UNKNOWN_CAP_WINDOW_MS,
  admitsNewRuns,
  freshestReading,
  isOverridable,
  limitState,
  pausesLoops,
  thresholdsFrom,
  type AccountLimitView,
  type LimitThresholds,
  type LimitVerdict,
  type OverridableState,
  type RunWait,
} from '@artscii/shared/limits';
import { TURN_JOB_KINDS } from '@artscii/shared/launcher';
import { resolveSettings } from '@artscii/shared/settings';
import type { Db } from '../db/database.ts';
import type { JobAdmission } from '../jobs/queue.ts';
import { readGlobalLayer } from '../settings/store.ts';
import { currentReadings, type HostReading } from './store.ts';

export interface LimitGateOptions {
  db: Db;
  now?: () => Date;
  /**
   * Labels for accounts without an `account` row: the fake hosts' canned accounts, whose keys are not hashes
   * (batches/fake-runner.ts). A real account without a row reads as `? <instance> on <host>`, the same as in the
   * launch dialog, so a cache display name never passes for one of the user's labels.
   */
  fallbackLabels?: ReadonlyMap<string, string>;
  /** The job kinds that start a turn; TURN_JOB_KINDS unless a test adds a kind a later unit brings. */
  turnKinds?: readonly string[];
}

/** What a turn job needs to be placed: the host, the instance and the model it runs on. */
export interface GateTarget {
  hostId: string;
  providerInstanceId: string;
  model: string;
  /**
   * The account key when the caller knows it from the host's capabilities (the launch dialog). A job only has
   * host and instance, which the host's latest limit report or the seeded targets map to the account.
   */
  accountKey?: string | null;
}

/** One target's share of a launch, for the dialog's estimate. */
export interface EstimateItem extends GateTarget {
  turns: number;
}

export interface EstimateRow {
  /** The account key, for grouping; it never leaves the server. */
  accountKey: string;
  limit: AccountLimitView;
  /** Turns of this item that cannot start now because of the account's state or the UNKNOWN cap. */
  waiting: number;
  wait: RunWait | null;
}

/**
 * `overLimit`: the state the target's account is in, which only "Start anyway" let this turn past; null when
 * the gate would have admitted it anyway.
 */
export type Decision =
  { admit: true; overLimit: OverridableState | null } | { admit: false; wait: RunWait };

export interface DecideHow {
  /**
   * An admitted turn takes its slot and its place under the UNKNOWN cap in this context, so the next call sees it,
   * and a turn held at the daily cap takes the place it gets when it starts, so the next held turn on the target
   * waits for the slot after it.
   */
  reserve?: boolean;
  /** False leaves max_parallel out. */
  slots?: boolean;
  /**
   * The job has an open "Start anyway": `NO-NEW` and `STALE` let it through. `SAVE`, the UNKNOWN cap and
   * max_parallel still hold, so it changes nothing else.
   */
  override?: boolean;
}

/** One consistent view of limits, slots and caps, read once and then asked for many jobs in queue order. */
export interface GateContext {
  /** Whether this target may start a turn now; `how` says what an admitted turn takes and what it may pass. */
  decide(target: GateTarget, how?: DecideHow): Decision;
  accountKeyOf(hostId: string, providerInstanceId: string): string;
  view(accountKey: string): AccountLimitView;
}

export interface LimitGate extends JobAdmission {
  context(): GateContext;
  /**
   * Why each queued turn job does not start yet, by its run id, simulated in the claim's order (created_at, id), so
   * the k-th run held on a capped target waits for the k-th slot to free up.
   */
  waits(): Map<string, RunWait>;
  /** Every account some runner reported, with its state now. */
  accounts(): AccountLimitView[];
  /** The account behind an instance on a host, as the launch dialog lists it; null when no runner reported it. */
  limitFor(
    hostId: string,
    providerInstanceId: string,
    accountKey: string | null,
  ): AccountLimitView | null;
  /** The dialog's per-target estimate: how many turns would wait, and why. */
  estimate(items: readonly EstimateItem[]): EstimateRow[];
  /**
   * The hook a loop calls before its next round: null when the round may start, the reason when the
   * account is `SAVE`. Running turns are never stopped by the gate; only the next round waits.
   */
  loopRound(target: Pick<GateTarget, 'hostId' | 'providerInstanceId'>): RunWait | null;
}

interface AccountRow {
  key_hash: string;
  label: string;
  max_parallel: number;
}

interface QueuedJob {
  run_id: string | null;
  /** 1 when the job has an open "Start anyway". */
  override: number;
  host_id: string | null;
  instance: string | null;
  model: string | null;
}

const targetKey = (t: GateTarget) => `${t.hostId}\u0000${t.providerInstanceId}\u0000${t.model}`;
const instanceKey = (hostId: string, instance: string) => `${hostId}\u0000${instance}`;

/**
 * The job queries, with each job placed on its host, instance and model: from its payload (`hostId`, `target`),
 * or else from the target of the run its payload names. They join `run` only for that placement and count every
 * job of the kinds asked for, so a run flagged as entered by mistake still counts the turns it spent; hence no
 * countedRun() (runs/counted-guard.test.ts lists this function).
 */
function prepareJobQueries(db: Db) {
  const placement = `coalesce(json_extract(j.payload_json, '$.hostId'), t.host_id) AS host_id,
            coalesce(json_extract(j.payload_json, '$.target.providerInstanceId'), t.provider_instance_id) AS instance,
            coalesce(json_extract(j.payload_json, '$.target.model'), t.model) AS model`;
  const from = `FROM job j
     LEFT JOIN run r ON r.id = json_extract(j.payload_json, '$.runId')
     LEFT JOIN target t ON t.id = r.target_id
     WHERE j.kind IN (SELECT value FROM json_each(@kinds))`;
  return {
    claimed: db.prepare<{ kinds: string }, Omit<QueuedJob, 'run_id' | 'override'>>(
      `SELECT ${placement} ${from} AND j.status = 'claimed'`,
    ),
    // Every counted turn's first claim, not just a count: when the cap was lowered below the count, the wait
    // ends when the (count − cap + 1)-th oldest turn leaves, not the oldest.
    // `> @since`: a turn leaves the window exactly 24 h after its first claim, the `until` a daily-cap wait shows.
    startedSince: db.prepare<
      { kinds: string; since: string },
      Omit<QueuedJob, 'run_id' | 'override'> & { first_claimed_at: string }
    >(
      `SELECT ${placement}, j.first_claimed_at
       ${from} AND j.first_claimed_at IS NOT NULL AND j.first_claimed_at > @since
       ORDER BY j.first_claimed_at`,
    ),
    // Same order as the queue's claim (created_at, id), so the board's simulation matches what will happen.
    queued: db.prepare<{ kinds: string }, QueuedJob>(
      `SELECT json_extract(j.payload_json, '$.runId') AS run_id, ${placement},
              EXISTS (SELECT 1 FROM job_limit_override o WHERE o.job_id = j.id AND o.used_at IS NULL) AS override
       ${from} AND j.status = 'queued'
       ORDER BY j.created_at, j.id`,
    ),
    runTarget: db.prepare<[string], { host_id: string; instance: string | null; model: string }>(
      `SELECT t.host_id, t.provider_instance_id AS instance, t.model
       FROM run r JOIN target t ON t.id = r.target_id WHERE r.id = ?`,
    ),
  };
}

export function createLimitGate(options: LimitGateOptions): LimitGate {
  const { db } = options;
  const now = options.now ?? (() => new Date());
  const fallbackLabels = options.fallbackLabels ?? new Map<string, string>();

  const accountRows = db.prepare<[], AccountRow>(
    'SELECT key_hash, label, max_parallel FROM account',
  );
  const targetAccounts = db.prepare<
    [],
    { host_id: string; provider_instance_id: string; key_hash: string }
  >(
    `SELECT DISTINCT t.host_id, t.provider_instance_id, a.key_hash
     FROM target t JOIN account a ON a.id = t.account_id
     WHERE t.provider_instance_id IS NOT NULL`,
  );
  const turnKinds = options.turnKinds ?? TURN_JOB_KINDS;
  const kinds = JSON.stringify(turnKinds);
  const jobs = prepareJobQueries(db);

  /**
   * A queued job's placement as the claim sees it, the same rule as the queries: the payload first, then the
   * run's target. Null for a kind that starts no turn, or for a turn job that cannot be placed; that one is let
   * through, so its runner fails it on the bad payload instead of the queue holding it without a reason.
   */
  function targetOf(kind: string, payload: unknown): GateTarget | null {
    if (!turnKinds.includes(kind) || typeof payload !== 'object' || payload === null) return null;
    const p = payload as {
      runId?: unknown;
      hostId?: unknown;
      target?: { providerInstanceId?: unknown; model?: unknown };
    };
    const str = (v: unknown) => (typeof v === 'string' ? v : null);
    let hostId = str(p.hostId);
    let instance = str(p.target?.providerInstanceId);
    let model = str(p.target?.model);
    if ((hostId === null || instance === null || model === null) && typeof p.runId === 'string') {
      const run = jobs.runTarget.get(p.runId);
      hostId ??= run?.host_id ?? null;
      instance ??= run?.instance ?? null;
      model ??= run?.model ?? null;
    }
    if (hostId === null || instance === null || model === null) return null;
    return { hostId, providerInstanceId: instance, model };
  }

  function thresholds(): LimitThresholds {
    return thresholdsFrom(resolveSettings({ global: readGlobalLayer(db).layer }).settings);
  }

  function context(): GateContext {
    const at = now();
    const t = thresholds();
    const readings = currentReadings(db);
    const accounts = new Map(accountRows.all().map((a) => [a.key_hash, a]));

    // Which account an instance is on each host: the host's latest report first, then the seeded targets.
    const byInstance = new Map<string, string>();
    for (const row of targetAccounts.all()) {
      byInstance.set(instanceKey(row.host_id, row.provider_instance_id), row.key_hash);
    }
    for (const r of readings) {
      for (const id of r.providerInstanceIds)
        byInstance.set(instanceKey(r.hostId, id), r.accountKey);
    }
    const accountKeyOf = (hostId: string, instance: string) =>
      byInstance.get(instanceKey(hostId, instance)) ?? `unreported:${hostId}/${instance}`;

    const readingsByAccount = new Map<string, HostReading[]>();
    for (const r of readings) {
      const list = readingsByAccount.get(r.accountKey) ?? [];
      list.push(r);
      readingsByAccount.set(r.accountKey, list);
    }
    const verdicts = new Map<string, LimitVerdict>();
    const verdictOf = (key: string): LimitVerdict => {
      let v = verdicts.get(key);
      if (!v) {
        v = limitState(freshestReading(readingsByAccount.get(key) ?? []), t, at);
        verdicts.set(key, v);
      }
      return v;
    };

    const running = new Map<string, number>();
    for (const j of jobs.claimed.all({ kinds })) {
      if (j.host_id === null || j.instance === null) continue;
      const key = accountKeyOf(j.host_id, j.instance);
      running.set(key, (running.get(key) ?? 0) + 1);
    }

    // The UNKNOWN cap counts turns, not runs: a run with follow-ups or loop rounds spends one turn each on
    // the account. Each turn job counts once, at its first claim, so a lease lost and claimed again is one turn.
    // Read only when an UNKNOWN account is asked about.
    // Per target, the first claims of its counted turns, oldest first (ISO strings sort as times).
    let started: Map<string, string[]> | null = null;
    const startedOf = (target: GateTarget): string[] => {
      if (started === null) {
        started = new Map();
        const since = new Date(at.getTime() - UNKNOWN_CAP_WINDOW_MS).toISOString();
        for (const row of jobs.startedSince.all({ kinds, since })) {
          if (row.host_id === null || row.instance === null || row.model === null) continue;
          const key = targetKey({
            hostId: row.host_id,
            providerInstanceId: row.instance,
            model: row.model,
          });
          const list = started.get(key) ?? [];
          list.push(row.first_claimed_at);
          started.set(key, list);
        }
      }
      let list = started.get(targetKey(target));
      if (!list) {
        list = [];
        started.set(targetKey(target), list);
      }
      return list;
    };
    // Per target, the projected starts of the turns held at the daily cap in this context, oldest first: each is a
    // virtual future turn. It holds the next held turn's place, but it is no turn in the last 24 h, so the reason's
    // count leaves it out. All of them lie after `at`, so they sort after every turn in startedOf().
    const projected = new Map<string, string[]>();
    const projectedOf = (target: GateTarget): string[] => {
      let list = projected.get(targetKey(target));
      if (!list) {
        list = [];
        projected.set(targetKey(target), list);
      }
      return list;
    };

    const labelOf = (key: string, hostId?: string, instance?: string): string => {
      const row = accounts.get(key);
      if (row) return row.label;
      const fallback = fallbackLabels.get(key);
      if (fallback) return fallback;
      const r = readingsByAccount.get(key)?.[0];
      const h = hostId ?? r?.hostId ?? '?';
      const i = instance ?? r?.providerInstanceIds[0] ?? '?';
      return `? ${i} on ${h}`;
    };
    const maxParallelOf = (key: string) => accounts.get(key)?.max_parallel ?? DEFAULT_MAX_PARALLEL;

    function view(key: string, hostId?: string, instance?: string): AccountLimitView {
      const v = verdictOf(key);
      const best = freshestReading(readingsByAccount.get(key) ?? []);
      return {
        accountLabel: labelOf(key, hostId, instance),
        state: v.state,
        reason: v.reason,
        resetsAt: v.resetsAt,
        fiveHour: best?.fiveHour ?? null,
        week: best?.week ?? null,
        checkedAt: best?.checkedAt ?? null,
        hosts: [...new Set((readingsByAccount.get(key) ?? []).map((r) => r.hostId))].sort(),
        maxParallel: maxParallelOf(key),
        running: running.get(key) ?? 0,
      };
    }

    function decide(target: GateTarget, how: DecideHow = {}): Decision {
      const reserve = how.reserve ?? false;
      const slots = how.slots ?? true;
      const key = target.accountKey ?? accountKeyOf(target.hostId, target.providerInstanceId);
      const v = verdictOf(key);
      const accountLabel = labelOf(key, target.hostId, target.providerInstanceId);
      // "Start anyway" passes NO-NEW and STALE only; the slot check below still applies to it.
      const overLimit = how.override === true && isOverridable(v.state) ? v.state : null;
      if (!admitsNewRuns(v.state) && overLimit === null) {
        return {
          admit: false,
          wait: {
            kind: 'limit',
            accountLabel,
            state: v.state,
            reason: v.reason,
            until: v.resetsAt,
          },
        };
      }
      if (v.state === 'UNKNOWN') {
        const started = startedOf(target);
        const ahead = projectedOf(target);
        // n counts the turns in the window now; the reason shows it. The held turns queued ahead of this one start
        // later and fill the window again, so they count toward the cap and the start time but not toward n.
        const n = started.length;
        const total = n + ahead.length;
        const cap = t.unknownDailyCap;
        if (total >= cap) {
          // A cap of 0 admits nothing, however many turns leave the window, so there is no time to show.
          // Otherwise the turn may start once total − cap + 1 turns have left: the (total − cap + 1)-th oldest
          // leaving drops the count to cap − 1. For the first held turn that is the (n − cap + 1)-th oldest real
          // turn; the k-th held turn waits k − 1 turns longer, and once that runs past the real turns, for
          // an earlier held turn's own start plus 24 h. max_parallel can hold it later still.
          let until: string | null = null;
          if (cap > 0) {
            const i = total - cap;
            const leaves = i < n ? started[i]! : ahead[i - n]!;
            until = new Date(Date.parse(leaves) + UNKNOWN_CAP_WINDOW_MS).toISOString();
            if (reserve) ahead.push(until);
          }
          return {
            admit: false,
            wait: {
              kind: 'daily-cap',
              accountLabel,
              state: v.state,
              reason:
                cap === 0
                  ? `no limit data, and the daily turn cap is 0, so no turn of ${target.model} on ${target.hostId} starts until the cap is raised in settings.`
                  : `no limit data, and ${n} turn${n === 1 ? '' : 's'} of ${target.model} on ${target.hostId} in the last 24 h (cap ${cap}).`,
              until,
            },
          };
        }
      }
      const max = maxParallelOf(key);
      const busy = running.get(key) ?? 0;
      if (slots && busy >= max) {
        return {
          admit: false,
          wait: {
            kind: 'parallel',
            accountLabel,
            state: v.state,
            reason: `${accountLabel} already runs ${busy} turn${busy === 1 ? '' : 's'} (max ${max} at a time, across hosts).`,
            until: null,
          },
        };
      }
      if (reserve) {
        if (slots) running.set(key, busy + 1);
        // Claimed now, so it is the newest and the list stays oldest first.
        if (v.state === 'UNKNOWN') startedOf(target).push(at.toISOString());
      }
      return { admit: true, overLimit };
    }

    return { decide, accountKeyOf, view: (key) => view(key) };
  }

  const gate: LimitGate = {
    context,

    begin() {
      const ctx = context();
      return (kind, payload, job) => {
        const target = targetOf(kind, payload);
        // Only turn jobs spend a model's limit; a capture or another local kind starts at once.
        if (target === null) return { admit: true, overLimit: null };
        const d = ctx.decide(target, { reserve: true, override: job.limitOverride });
        return d.admit ? d : { admit: false };
      };
    },

    waits() {
      const ctx = context();
      const out = new Map<string, RunWait>();
      for (const j of jobs.queued.all({ kinds })) {
        if (j.run_id === null || j.host_id === null || j.instance === null || j.model === null) {
          continue;
        }
        const d = ctx.decide(
          { hostId: j.host_id, providerInstanceId: j.instance, model: j.model },
          { reserve: true, override: j.override === 1 },
        );
        if (!d.admit) out.set(j.run_id, d.wait);
      }
      return out;
    },

    accounts() {
      const ctx = context();
      const keys = [...new Set(currentReadings(db).map((r) => r.accountKey))];
      return keys
        .map((k) => ctx.view(k))
        .sort((a, b) => a.accountLabel.localeCompare(b.accountLabel));
    },

    limitFor(hostId, providerInstanceId, accountKey) {
      const ctx = context();
      const key = accountKey ?? ctx.accountKeyOf(hostId, providerInstanceId);
      const reported = currentReadings(db).some((r) => r.accountKey === key);
      return reported ? ctx.view(key) : null;
    },

    estimate(items) {
      const ctx = context();
      return items.map((item) => {
        const key = item.accountKey ?? ctx.accountKeyOf(item.hostId, item.providerInstanceId);
        let waiting = 0;
        let wait: RunWait | null = null;
        // Slots are left out: a full slot only means the turns run one after the other, which is not waiting on
        // a limit. Each admitted turn still counts against the UNKNOWN cap, so under a cap of 10 the 11th of 15
        // turns waits.
        for (let i = 0; i < item.turns; i++) {
          const d = ctx.decide(item, { reserve: true, slots: false });
          if (!d.admit) {
            waiting = item.turns - i;
            wait = d.wait;
            break;
          }
        }
        return { accountKey: key, limit: ctx.view(key), waiting, wait };
      });
    },

    loopRound(target) {
      const ctx = context();
      const key = ctx.accountKeyOf(target.hostId, target.providerInstanceId);
      const v = ctx.view(key);
      if (!pausesLoops(v.state)) return null;
      return {
        kind: 'limit',
        accountLabel: v.accountLabel,
        state: v.state,
        reason: `${v.reason} Running turns finish; the loop waits before its next round.`,
        until: v.resetsAt,
      };
    },
  };

  return gate;
}
