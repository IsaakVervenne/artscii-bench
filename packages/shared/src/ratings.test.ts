import { describe, expect, it } from 'vitest';
import {
  PRIOR_TIES,
  RATING_SCALE,
  RATING_START,
  rateMatches,
  type Match,
  type MatchResult,
  type RatingTable,
} from './ratings.ts';

function repeat(a: string, b: string, result: MatchResult, times: number): Match[] {
  return Array.from({ length: times }, () => ({ a, b, result }));
}

function byId(table: RatingTable, id: string) {
  const row = table.ratings.find((r) => r.id === id);
  if (!row) throw new Error(`no rating for ${id}`);
  return row;
}

// A small league with every result kind, used by the symmetry and reference checks.
const LEAGUE: Match[] = [
  ...repeat('p', 'q', 'a', 3),
  ...repeat('p', 'q', 'b', 1),
  ...repeat('q', 'r', 'a', 2),
  ...repeat('q', 'r', 'tie', 2),
  ...repeat('r', 's', 'b', 1),
  ...repeat('r', 's', 'a', 2),
  ...repeat('p', 's', 'a', 4),
  ...repeat('p', 's', 'both-bad', 1),
  ...repeat('q', 's', 'tie', 1),
];

/**
 * Checks the fit without the module's solver: at the maximum every id's observed wins (ties as halves, the prior's
 * virtual ties included) equal its expected wins under the fitted strengths.
 */
function expectStationary(table: RatingTable, matches: readonly Match[]) {
  const strength = new Map(
    table.ratings.map((r) => [r.id, 10 ** ((r.rating - RATING_START) / RATING_SCALE)]),
  );
  const observed = new Map([...strength.keys()].map((id) => [id, PRIOR_TIES / 2]));
  const expected = new Map([...strength].map(([id, p]) => [id, (PRIOR_TIES * p) / (p + 1)]));
  for (const m of matches) {
    if (m.result === 'both-bad') continue;
    const pa = strength.get(m.a)!;
    const pb = strength.get(m.b)!;
    const scoreA = m.result === 'a' ? 1 : m.result === 'b' ? 0 : 0.5;
    observed.set(m.a, observed.get(m.a)! + scoreA);
    observed.set(m.b, observed.get(m.b)! + 1 - scoreA);
    expected.set(m.a, expected.get(m.a)! + pa / (pa + pb));
    expected.set(m.b, expected.get(m.b)! + pb / (pa + pb));
  }
  for (const id of strength.keys()) {
    expect(expected.get(id)!, id).toBeCloseTo(observed.get(id)!, 5);
  }
}

describe('rateMatches', () => {
  it('rates two equal players at 1500', () => {
    const table = rateMatches([...repeat('x', 'y', 'a', 5), ...repeat('x', 'y', 'b', 5)]);
    expect(byId(table, 'x').rating).toBeCloseTo(RATING_START, 6);
    expect(byId(table, 'y').rating).toBeCloseTo(RATING_START, 6);
    expect(byId(table, 'x').low).toBeLessThan(RATING_START);
    expect(byId(table, 'x').high).toBeGreaterThan(RATING_START);
    expect(table.converged).toBe(true);
  });

  it('rates players who only tied at 1500 each', () => {
    const table = rateMatches(repeat('x', 'y', 'tie', 6));
    for (const row of table.ratings) {
      expect(row.rating).toBeCloseTo(RATING_START, 6);
      expect(row.ties).toBe(6);
    }
  });

  it('puts a clear winner above 1500 and its loser below, with intervals that do not overlap', () => {
    const table = rateMatches([...repeat('w', 'l', 'a', 18), ...repeat('w', 'l', 'b', 2)]);
    const w = byId(table, 'w');
    const l = byId(table, 'l');
    expect(table.ratings.map((r) => r.id)).toEqual(['w', 'l']);
    expect(w.rating - l.rating).toBeGreaterThan(200);
    expect(w.low).toBeGreaterThan(RATING_START);
    expect(l.high).toBeLessThan(RATING_START);
    expect(w.low).toBeLessThanOrEqual(w.rating);
    expect(w.high).toBeGreaterThanOrEqual(w.rating);
    expect([w.wins, w.losses, l.wins, l.losses]).toEqual([18, 2, 2, 18]);
  });

  it('keeps an undefeated player finite', () => {
    const table = rateMatches(repeat('champ', 'chump', 'a', 200));
    const champ = byId(table, 'champ');
    for (const value of [champ.rating, champ.low, champ.high]) {
      expect(Number.isFinite(value)).toBe(true);
    }
    expect(champ.rating).toBeGreaterThan(RATING_START + 400);
    // The two prior ties against the 1500 anchor cap it well below this.
    expect(champ.rating).toBeLessThan(RATING_START + 2000);
    expect(table.converged).toBe(true);
  });

  it('ignores which side a match was shown on', () => {
    const swapped = LEAGUE.map((m): Match => ({
      a: m.b,
      b: m.a,
      result: m.result === 'a' ? 'b' : m.result === 'b' ? 'a' : m.result,
    }));
    expect(rateMatches(swapped)).toEqual(rateMatches(LEAGUE));
  });

  it('mirrors every rating around 1500 when every result is reversed', () => {
    const reversed = LEAGUE.map((m): Match => ({
      ...m,
      result: m.result === 'a' ? 'b' : m.result === 'b' ? 'a' : m.result,
    }));
    const before = rateMatches(LEAGUE);
    const after = rateMatches(reversed);
    for (const row of before.ratings) {
      expect(byId(after, row.id).rating).toBeCloseTo(2 * RATING_START - row.rating, 4);
    }
  });

  it('matches the two-player reference value', () => {
    // 'x' wins 7 of 10 against 'y'. Reference, computed without the module's solver: with the prior the log-likelihood is
    //   7·ln(px/(px+py)) + 3·ln(py/(px+py)) + Σ_{i∈{x,y}} PRIOR_TIES·½·(ln(pi/(pi+1)) + ln(1/(pi+1))),
    // and swapping x and y while inverting every strength maps the problem onto itself, so py = 1/px. Setting the
    // derivative in ln(px) to zero then leaves one equation in t = px:
    //   7 + PRIOR_TIES/2 = 10·t²/(t²+1) + PRIOR_TIES·t/(t+1),
    // whose left side minus right side falls monotonically in t, so bisection finds its only root. With
    // PRIOR_TIES = 2 that is t ≈ 1.461896, so x ≈ 1565.97 and y ≈ 1434.03.
    const k = PRIOR_TIES;
    let lo = 1;
    let hi = 1000;
    for (let step = 0; step < 200; step++) {
      const t = (lo + hi) / 2;
      if ((10 * t * t) / (t * t + 1) + (k * t) / (t + 1) > 7 + k / 2) hi = t;
      else lo = t;
    }
    const expected = RATING_START + RATING_SCALE * Math.log10(lo);

    const table = rateMatches([...repeat('x', 'y', 'a', 7), ...repeat('x', 'y', 'b', 3)]);
    expect(byId(table, 'x').rating).toBeCloseTo(expected, 3);
    expect(byId(table, 'y').rating).toBeCloseTo(2 * RATING_START - expected, 3);
    if (PRIOR_TIES === 2) expect(byId(table, 'x').rating).toBeCloseTo(1565.97, 2);
  });

  it('lands on a stationary point of the likelihood', () => {
    expectStationary(rateMatches(LEAGUE), LEAGUE);
  });

  it('converges on a sparse league of 60 ids with a dominant one', () => {
    // A fixed linear congruential generator, so the league is the same on every run.
    let state = 7;
    const random = () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
    const skill = Array.from({ length: 60 }, (_, k) => (k === 0 ? 6 : random() * 3 - 1.5));
    const matches: Match[] = [];
    for (let k = 0; k < 400; k++) {
      const a = Math.floor(random() * 60);
      const b = (a + 1 + Math.floor(random() * 59)) % 60;
      const winsA = random() < 1 / (1 + Math.exp(skill[b]! - skill[a]!));
      const roll = random();
      const result = roll < 0.1 ? 'both-bad' : roll < 0.15 ? 'tie' : winsA ? 'a' : 'b';
      matches.push({ a: `o${a}`, b: `o${b}`, result });
    }
    const table = rateMatches(matches, { samples: 200 });
    expect(table.converged).toBe(true);
    expect(table.ratings[0]!.id).toBe('o0');
    expectStationary(table, matches);
  });

  it('converges on a chain of undefeated ids, where the Newton system is nearly singular', () => {
    // Each id beat the next 100 times and never lost, so ratings spread over thousands of points and the prior's
    // curvature at the ends underflows to almost nothing. A full Newton step then never shrinks below the tolerance
    // (gradient rounding over near-zero curvature), so convergence has to be judged on the step actually taken.
    const matches: Match[] = [];
    for (let k = 0; k < 40; k++) {
      matches.push(
        ...repeat(`c${String(k).padStart(2, '0')}`, `c${String(k + 1).padStart(2, '0')}`, 'a', 100),
      );
    }
    const table = rateMatches(matches, { samples: 50 });
    expect(table.converged).toBe(true);
    expect(table.ratings.map((r) => r.id)).toEqual(
      matches
        .map((m) => m.a)
        .filter((id, k, all) => all.indexOf(id) === k)
        .concat('c40'),
    );
    for (const row of table.ratings)
      expect(Number.isFinite(row.low) && Number.isFinite(row.high)).toBe(true);
    expectStationary(table, matches);
  });

  it('repeats its bootstrap for the same seed, whatever order the matches come in', () => {
    const first = rateMatches(LEAGUE, { seed: 42, samples: 300 });
    const again = rateMatches([...LEAGUE].reverse(), { seed: 42, samples: 300 });
    expect(again).toEqual(first);

    const other = rateMatches(LEAGUE, { seed: 43, samples: 300 });
    expect(other.ratings.map((r) => r.rating)).toEqual(first.ratings.map((r) => r.rating));
    expect(other.ratings.map((r) => [r.low, r.high])).not.toEqual(
      first.ratings.map((r) => [r.low, r.high]),
    );
  });

  it('does not rate both-bad matches but reports their rate per id', () => {
    const table = rateMatches([
      { a: 'm', b: 'n', result: 'a' },
      { a: 'm', b: 'n', result: 'both-bad' },
      { a: 'm', b: 'o', result: 'both-bad' },
      { a: 'm', b: 'n', result: 'tie' },
      { a: 'o', b: 'z', result: 'both-bad' },
    ]);
    expect([table.matches, table.ratedMatches, table.bothBadMatches]).toEqual([5, 2, 3]);

    const m = byId(table, 'm');
    expect([m.rated, m.bothBad, m.bothBadRate]).toEqual([2, 2, 0.5]);
    expect(byId(table, 'n').bothBadRate).toBeCloseTo(1 / 3, 12);

    // Only both-bad matches: listed, unrated, at 1500 from the prior alone.
    const o = byId(table, 'o');
    expect([o.rated, o.bothBad, o.bothBadRate]).toEqual([0, 2, 1]);
    expect([o.rating, o.low, o.high]).toEqual([RATING_START, RATING_START, RATING_START]);

    // The same rated matches without the both-bad ones give the same ratings for m and n.
    const ratedOnly = rateMatches([
      { a: 'm', b: 'n', result: 'a' },
      { a: 'm', b: 'n', result: 'tie' },
    ]);
    expect(m.rating).toBeCloseTo(byId(ratedOnly, 'm').rating, 5);
  });

  it('returns an empty table for no matches', () => {
    expect(rateMatches([])).toMatchObject({
      ratings: [],
      matches: 0,
      ratedMatches: 0,
      converged: true,
    });
  });

  it('refuses malformed input', () => {
    expect(() => rateMatches([{ a: 'x', b: 'x', result: 'a' }])).toThrow(/two different ids/);
    expect(() => rateMatches([{ a: 'x', b: '', result: 'a' }])).toThrow(/non-empty ids/);
    expect(() => rateMatches([{ a: 'x', b: 'y', result: 'draw' as MatchResult }])).toThrow(
      /unknown match result/,
    );
    expect(() => rateMatches([], { samples: 0 })).toThrow(/samples/);
    expect(() => rateMatches([], { seed: -1 })).toThrow(/seed/);
  });
});
