import { describe, expect, it } from 'vitest';
import {
  admitsNewRuns,
  freshestReading,
  limitState,
  pausesLoops,
  thresholdsFrom,
  type LimitReading,
} from './limits.ts';
import { defaultSettings } from './settings.ts';

const NOW = new Date('2026-11-27T12:00:00.000Z');
const T = thresholdsFrom(defaultSettings());

function reading(fiveHour: number | null, week: number | null, ageMin = 1): LimitReading {
  return {
    checkedAt: new Date(NOW.getTime() - ageMin * 60_000).toISOString(),
    fiveHour:
      fiveHour === null ? null : { usedPercent: fiveHour, resetsAt: '2026-11-27T14:00:00.000Z' },
    week: week === null ? null : { usedPercent: week, resetsAt: '2026-11-30T08:00:00.000Z' },
    unavailable: null,
  };
}

const state = (r: LimitReading | null) => limitState(r, T, NOW).state;

describe('limit thresholds from settings', () => {
  it('takes the documented defaults', () => {
    expect(T).toEqual({
      noNew5hPct: 60,
      noNewWeekPct: 90,
      save5hPct: 90,
      saveWeekPct: 98,
      staleAfterMin: 15,
      unknownDailyCap: 30,
    });
  });
});

describe('limitState at each boundary', () => {
  it('is OK below every threshold', () => {
    expect(state(reading(59, 89))).toBe('OK');
    expect(state(reading(0, 0))).toBe('OK');
  });

  it('is NO-NEW at 60 % of the 5 h window, not at 59 %', () => {
    expect(state(reading(59, 10))).toBe('OK');
    expect(state(reading(60, 10))).toBe('NO-NEW');
  });

  it('is NO-NEW at 90 % of the week, not at 89 %', () => {
    expect(state(reading(10, 89))).toBe('OK');
    expect(state(reading(10, 90))).toBe('NO-NEW');
  });

  it('is SAVE at 90 % of the 5 h window, NO-NEW at 89 %', () => {
    expect(state(reading(89, 10))).toBe('NO-NEW');
    expect(state(reading(90, 10))).toBe('SAVE');
  });

  it('is SAVE at 98 % of the week, NO-NEW at 97 %', () => {
    expect(state(reading(10, 97))).toBe('NO-NEW');
    expect(state(reading(10, 98))).toBe('SAVE');
  });

  it('is STALE once the data is older than 15 min, not at exactly 15 min', () => {
    expect(state(reading(10, 10, 15))).toBe('OK');
    expect(state(reading(10, 10, 15.001))).toBe('STALE');
    expect(state(reading(70, 10, 40))).toBe('STALE');
  });

  it('keeps SAVE when the data is stale, so loops keep pausing', () => {
    const v = limitState(reading(93, 10, 40), T, NOW);
    expect(v.state).toBe('SAVE');
    expect(v.reason).toContain('stale');
  });

  it('is STALE when the cache does not say when it was checked', () => {
    expect(state({ ...reading(10, 10), checkedAt: null })).toBe('STALE');
  });

  it('is UNKNOWN without windows or without a reading', () => {
    expect(state(null)).toBe('UNKNOWN');
    const v = limitState({ ...reading(null, null), unavailable: 'unsupported' }, T, NOW);
    expect(v.state).toBe('UNKNOWN');
    expect(v.reason).toContain('unsupported');
    expect(v.reason).toContain('30 turns per target');
  });

  it('works with one window only', () => {
    expect(state(reading(61, null))).toBe('NO-NEW');
    expect(state(reading(null, 99))).toBe('SAVE');
  });

  it('follows changed thresholds', () => {
    const strict = { ...T, noNew5hPct: 20, staleAfterMin: 5 };
    expect(limitState(reading(20, 0), strict, NOW).state).toBe('NO-NEW');
    expect(limitState(reading(0, 0, 6), strict, NOW).state).toBe('STALE');
  });

  it('gives the latest reset of the windows that reached a threshold', () => {
    expect(limitState(reading(65, 10), T, NOW).resetsAt).toBe('2026-11-27T14:00:00.000Z');
    expect(limitState(reading(65, 92), T, NOW).resetsAt).toBe('2026-11-30T08:00:00.000Z');
    expect(limitState(reading(10, 10), T, NOW).resetsAt).toBeNull();
    const v = limitState(reading(65, 10), T, NOW);
    expect(v.reason).toBe('5 h at 65 % (NO-NEW from 60 %).');
    expect(v.triggers).toEqual([
      { window: 'fiveHour', usedPercent: 65, threshold: 60, resetsAt: '2026-11-27T14:00:00.000Z' },
    ]);
  });
});

describe('freshestReading', () => {
  it('takes the newest checkedAt across hosts', () => {
    const old = reading(70, 10, 40);
    const fresh = reading(42, 10, 2);
    expect(freshestReading([old, fresh])).toBe(fresh);
    expect(freshestReading([fresh, old])).toBe(fresh);
  });

  it('prefers a reading with windows over one without', () => {
    const none = { ...reading(null, null, 0), unavailable: 'no usageLimits in the cache' };
    const old = reading(42, 10, 40);
    expect(freshestReading([none, old])).toBe(old);
    expect(freshestReading([])).toBeNull();
  });
});

describe('what each state allows', () => {
  it('starts new runs only in OK and UNKNOWN, and pauses loops only in SAVE', () => {
    expect(
      ['OK', 'NO-NEW', 'STALE', 'SAVE', 'UNKNOWN'].filter((s) => admitsNewRuns(s as never)),
    ).toEqual(['OK', 'UNKNOWN']);
    expect(
      ['OK', 'NO-NEW', 'STALE', 'SAVE', 'UNKNOWN'].filter((s) => pausesLoops(s as never)),
    ).toEqual(['SAVE']);
  });
});
