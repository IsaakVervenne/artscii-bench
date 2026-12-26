// The limit gate per account. The thresholds are ArtSCII's own settings.
// One account can sit on several hosts under different instance ids, so a state belongs to an account, never to an
// instance id.
import type { LimitWindow } from './launcher.ts';
import type { Settings } from './settings.ts';

export const LIMITS_PATH = '/api/limits';

/**
 * `OK`: start runs, up to the account's max_parallel. `NO-NEW`: keep its runs queued until a window resets.
 * `STALE`: the cache is too old to trust, treated as `NO-NEW`. `SAVE`: running turns finish, loops pause before
 * their next round. `UNKNOWN`: the account reports no limits (Antigravity, DeepSeek); runs are allowed under a
 * per-target cap per 24 hours.
 */
export const LIMIT_STATES = ['OK', 'NO-NEW', 'STALE', 'SAVE', 'UNKNOWN'] as const;
export type LimitState = (typeof LIMIT_STATES)[number];

/** An account without an `account` row (the fake hosts' canned accounts) runs one turn at a time. */
export const DEFAULT_MAX_PARALLEL = 1;
/** The window the `UNKNOWN` cap counts turns in. Rolling, so it means the same in every time zone. */
export const UNKNOWN_CAP_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface LimitThresholds {
  noNew5hPct: number;
  noNewWeekPct: number;
  save5hPct: number;
  saveWeekPct: number;
  staleAfterMin: number;
  unknownDailyCap: number;
}

type LimitSettings = Pick<
  Settings,
  | 'limits.noNew5hPct'
  | 'limits.noNewWeekPct'
  | 'limits.save5hPct'
  | 'limits.saveWeekPct'
  | 'limits.staleAfterMin'
  | 'limits.unknownDailyCap'
>;

export function thresholdsFrom(settings: LimitSettings): LimitThresholds {
  return {
    noNew5hPct: settings['limits.noNew5hPct'],
    noNewWeekPct: settings['limits.noNewWeekPct'],
    save5hPct: settings['limits.save5hPct'],
    saveWeekPct: settings['limits.saveWeekPct'],
    staleAfterMin: settings['limits.staleAfterMin'],
    unknownDailyCap: settings['limits.unknownDailyCap'],
  };
}

/** What a host's cache said about one account, at the cache's own `checkedAt`. */
export interface LimitReading {
  checkedAt: string | null;
  fiveHour: LimitWindow | null;
  week: LimitWindow | null;
  /** Why the cache has no windows (`unsupported` for DeepSeek, no `usageLimits` for Antigravity). */
  unavailable: string | null;
}

/** A window that reached a threshold. */
export interface LimitTrigger {
  window: 'fiveHour' | 'week';
  usedPercent: number;
  threshold: number;
  resetsAt: string | null;
}

export interface LimitVerdict {
  state: LimitState;
  /** One sentence without times in it; the UI adds `resetsAt` in the viewer's time zone. */
  reason: string;
  /** When the account can take new runs again: the latest reset among the windows that reached a threshold. */
  resetsAt: string | null;
  triggers: LimitTrigger[];
}

const WINDOW_NAMES: Record<LimitTrigger['window'], string> = { fiveHour: '5 h', week: 'week' };

function triggered(reading: LimitReading, fiveHourAt: number, weekAt: number): LimitTrigger[] {
  const out: LimitTrigger[] = [];
  if (reading.fiveHour && reading.fiveHour.usedPercent >= fiveHourAt) {
    out.push({
      window: 'fiveHour',
      usedPercent: reading.fiveHour.usedPercent,
      threshold: fiveHourAt,
      resetsAt: reading.fiveHour.resetsAt,
    });
  }
  if (reading.week && reading.week.usedPercent >= weekAt) {
    out.push({
      window: 'week',
      usedPercent: reading.week.usedPercent,
      threshold: weekAt,
      resetsAt: reading.week.resetsAt,
    });
  }
  return out;
}

function latestReset(triggers: LimitTrigger[]): string | null {
  const times = triggers.map((t) => t.resetsAt).filter((t): t is string => t !== null);
  if (times.length === 0) return null;
  return times.reduce((a, b) => (Date.parse(a) >= Date.parse(b) ? a : b));
}

function triggerText(state: string, triggers: LimitTrigger[]): string {
  return triggers
    .map((t) => `${WINDOW_NAMES[t.window]} at ${t.usedPercent} % (${state} from ${t.threshold} %)`)
    .join(', ');
}

/** "5 h 42 %, week 71 %", or what is missing. */
export function usageText(reading: Pick<LimitReading, 'fiveHour' | 'week'>): string {
  const parts: string[] = [];
  if (reading.fiveHour) parts.push(`5 h ${reading.fiveHour.usedPercent} %`);
  if (reading.week) parts.push(`week ${reading.week.usedPercent} %`);
  return parts.join(', ');
}

/**
 * The state of one account. Pure. Thresholds count "at or above"; data counts as stale once it is older than
 * `staleAfterMin` (exactly that old is still fresh). Stale data never loosens the gate: an old reading that
 * already says `SAVE` stays `SAVE`, so loops keep pausing; any other stale reading is `STALE`.
 */
export function limitState(
  reading: LimitReading | null,
  t: LimitThresholds,
  now: Date,
): LimitVerdict {
  if (!reading || (!reading.fiveHour && !reading.week)) {
    return {
      state: 'UNKNOWN',
      reason: `No limit data (${reading?.unavailable ?? 'no report from a runner yet'}); at most ${t.unknownDailyCap} turns per target in 24 h.`,
      resetsAt: null,
      triggers: [],
    };
  }
  const save = triggered(reading, t.save5hPct, t.saveWeekPct);
  const noNew = save.length > 0 ? [] : triggered(reading, t.noNew5hPct, t.noNewWeekPct);
  const checked = reading.checkedAt === null ? Number.NaN : Date.parse(reading.checkedAt);
  const stale = Number.isNaN(checked) || now.getTime() - checked > t.staleAfterMin * 60 * 1000;

  if (save.length > 0) {
    return {
      state: 'SAVE',
      reason: `${triggerText('SAVE', save)}${stale ? '; the data is stale too' : ''}.`,
      resetsAt: latestReset(save),
      triggers: save,
    };
  }
  if (stale) {
    return {
      state: 'STALE',
      reason:
        reading.checkedAt === null
          ? 'The cache does not say when it was checked; treated as NO-NEW.'
          : `The limit data is older than ${t.staleAfterMin} min; treated as NO-NEW until the cache is checked again.`,
      resetsAt: null,
      triggers: noNew,
    };
  }
  if (noNew.length > 0) {
    return {
      state: 'NO-NEW',
      reason: `${triggerText('NO-NEW', noNew)}.`,
      resetsAt: latestReset(noNew),
      triggers: noNew,
    };
  }
  return { state: 'OK', reason: `${usageText(reading)}.`, resetsAt: null, triggers: [] };
}

/**
 * One account seen on several hosts: the reading with the newest `checkedAt` wins, since every host's cache
 * describes the same subscription. A reading with windows beats one without, so a host whose cache lacks
 * `usageLimits` cannot turn a known account into `UNKNOWN`.
 */
export function freshestReading(readings: readonly LimitReading[]): LimitReading | null {
  let best: LimitReading | null = null;
  const at = (r: LimitReading) => (r.checkedAt === null ? -Infinity : Date.parse(r.checkedAt));
  const hasWindows = (r: LimitReading) => r.fiveHour !== null || r.week !== null;
  for (const r of readings) {
    if (
      best === null ||
      (hasWindows(r) && !hasWindows(best)) ||
      (hasWindows(r) === hasWindows(best) && at(r) > at(best))
    ) {
      best = r;
    }
  }
  return best;
}

/** New runs may start in these states (`UNKNOWN` only under its cap). */
export function admitsNewRuns(state: LimitState): boolean {
  return state === 'OK' || state === 'UNKNOWN';
}

/**
 * The states "Start anyway" lets one queued run past. `SAVE` is left out on purpose: it protects the turns
 * already running, and the `UNKNOWN` daily cap and max_parallel are not states at all.
 */
export const OVERRIDABLE_STATES = ['NO-NEW', 'STALE'] as const;
export type OverridableState = (typeof OVERRIDABLE_STATES)[number];

export function isOverridable(state: LimitState): state is OverridableState {
  return (OVERRIDABLE_STATES as readonly LimitState[]).includes(state);
}

/** A loop pauses before its next round in this state (the hook an iteration loop calls). */
export function pausesLoops(state: LimitState): boolean {
  return state === 'SAVE';
}

// --- API ---

/** One account's state as the launch dialog and `GET /api/limits` show it. The account key stays on the server. */
export interface AccountLimitView {
  accountLabel: string;
  state: LimitState;
  reason: string;
  resetsAt: string | null;
  fiveHour: LimitWindow | null;
  week: LimitWindow | null;
  checkedAt: string | null;
  /** The hosts whose runners reported this account. */
  hosts: string[];
  maxParallel: number;
  /** Run jobs of this account claimed right now, on every host. */
  running: number;
}

/** Why a queued run does not start yet. */
export type RunWaitKind = 'limit' | 'parallel' | 'daily-cap';

export interface RunWait {
  kind: RunWaitKind;
  accountLabel: string;
  state: LimitState;
  /** One sentence without times in it. */
  reason: string;
  /**
   * When it may start: the window reset for `limit`; for `daily-cap`, when enough counted turns have left the
   * 24 h to drop below the cap, after the runs held ahead of it on the same target have taken their slots (null
   * under a cap of 0, which never admits). A lower bound: max_parallel can hold the run later still.
   */
  until: string | null;
}

// --- Start anyway ---

/** "Start anyway" pressed for a queued run; the run's next claim consumes it. */
export interface StartAnywaySet {
  setAt: string;
  /** The state the run waited on when the button was pressed. */
  state: OverridableState;
}

/** A run whose claim the gate let past `NO-NEW` or `STALE` because of "Start anyway". */
export interface StartedOverLimit {
  /** The claim that started it. */
  at: string;
  state: OverridableState;
  accountLabel: string;
  /** The gate's reason when the button was pressed ("week at 95 % (NO-NEW from 90 %)."). */
  reason: string;
}
