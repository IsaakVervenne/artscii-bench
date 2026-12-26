// Limit readings per host and account. The runner reports what its host's caches say
// every minute (`@artscii/runner/limits`); this keeps the history and answers "what is the latest reading".
import { monotonicFactory } from 'ulid';
import type { AccountLimit, LimitWindow } from '@artscii/shared/launcher';
import type { LimitReading } from '@artscii/shared/limits';
import type { Db } from '../db/database.ts';

// Monotonic, so of two rows written in the same millisecond the later one sorts last.
const ulid = monotonicFactory();

interface LimitRow {
  id: string;
  host_id: string;
  account_key: string;
  provider_instance_ids_json: string;
  checked_at: string | null;
  five_hour_pct: number | null;
  five_hour_resets_at: string | null;
  week_pct: number | null;
  week_resets_at: string | null;
  unavailable: string | null;
  first_reported_at: string;
  reported_at: string;
}

/** The latest reading of one account on one host, with the instances it goes by there. */
export interface HostReading extends LimitReading {
  hostId: string;
  accountKey: string;
  providerInstanceIds: string[];
  reportedAt: string;
}

// The caches hold integers, but nothing stops a later T3 from writing 42.5 or 101; the column is a STRICT integer.
const pct = (w: LimitWindow | null) =>
  w === null || !Number.isFinite(w.usedPercent)
    ? null
    : Math.min(100, Math.max(0, Math.round(w.usedPercent)));

const windowOf = (p: number | null, resetsAt: string | null): LimitWindow | null =>
  p === null ? null : { usedPercent: p, resetsAt };

function toReading(row: LimitRow): HostReading {
  return {
    hostId: row.host_id,
    accountKey: row.account_key,
    providerInstanceIds: JSON.parse(row.provider_instance_ids_json) as string[],
    checkedAt: row.checked_at,
    fiveHour: windowOf(row.five_hour_pct, row.five_hour_resets_at),
    week: windowOf(row.week_pct, row.week_resets_at),
    unavailable: row.unavailable,
    reportedAt: row.reported_at,
  };
}

/**
 * Stores one report of a host. An account whose values match its latest row there only moves that row's
 * `checked_at` and `reported_at`; anything else adds a row, so the history has one row per change.
 */
export function recordLimits(
  db: Db,
  hostId: string,
  limits: readonly AccountLimit[],
  now: Date,
): { added: number; touched: number } {
  const at = now.toISOString();
  const latest = db.prepare<[string, string], LimitRow>(
    `SELECT * FROM account_limit WHERE host_id = ? AND account_key = ?
     ORDER BY reported_at DESC, id DESC LIMIT 1`,
  );
  const insert = db.prepare(
    `INSERT INTO account_limit (id, host_id, account_key, provider_instance_ids_json, checked_at, five_hour_pct,
                                five_hour_resets_at, week_pct, week_resets_at, unavailable, first_reported_at,
                                reported_at)
     VALUES (@id, @hostId, @accountKey, @instances, @checkedAt, @fivePct, @fiveResets, @weekPct, @weekResets,
             @unavailable, @at, @at)`,
  );
  const touch = db.prepare(
    'UPDATE account_limit SET checked_at = @checkedAt, reported_at = @at WHERE id = @id',
  );
  let added = 0;
  let touched = 0;
  db.transaction(() => {
    for (const l of limits) {
      const row = {
        hostId,
        accountKey: l.accountKey,
        instances: JSON.stringify([...l.providerInstanceIds].sort()),
        checkedAt: l.checkedAt,
        fivePct: pct(l.fiveHour),
        fiveResets: l.fiveHour?.resetsAt ?? null,
        weekPct: pct(l.week),
        weekResets: l.week?.resetsAt ?? null,
        unavailable: l.unavailable,
        at,
      };
      const prev = latest.get(hostId, l.accountKey);
      const same =
        prev !== undefined &&
        prev.provider_instance_ids_json === row.instances &&
        prev.five_hour_pct === row.fivePct &&
        prev.five_hour_resets_at === row.fiveResets &&
        prev.week_pct === row.weekPct &&
        prev.week_resets_at === row.weekResets &&
        prev.unavailable === row.unavailable;
      if (same) {
        touch.run({ id: prev.id, checkedAt: row.checkedAt, at });
        touched++;
      } else {
        insert.run({ ...row, id: ulid() });
        added++;
      }
    }
  })();
  return { added, touched };
}

/**
 * The accounts of every host's latest report: the rows whose `reported_at` is that host's newest. An account a
 * host stopped reporting drops out with its next report. Two reports in the same millisecond share that time,
 * so per host and account only the last row written counts.
 */
export function currentReadings(db: Db): HostReading[] {
  const rows = db
    .prepare<[], LimitRow>(
      `SELECT a.* FROM account_limit a
       JOIN (SELECT host_id, max(reported_at) AS at FROM account_limit GROUP BY host_id) last
         ON last.host_id = a.host_id AND last.at = a.reported_at
       ORDER BY a.host_id, a.account_key, a.id`,
    )
    .all();
  const latest = new Map<string, LimitRow>();
  for (const row of rows) latest.set(`${row.host_id}\u0000${row.account_key}`, row);
  return [...latest.values()].map(toReading);
}

/** Every stored reading of one account, oldest first: the usage history a cost chart draws. */
export function limitHistory(db: Db, accountKey: string): HostReading[] {
  return db
    .prepare<[string], LimitRow>(
      'SELECT * FROM account_limit WHERE account_key = ? ORDER BY first_reported_at, id',
    )
    .all(accountKey)
    .map(toReading);
}
