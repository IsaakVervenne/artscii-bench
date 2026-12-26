// Arena ratings: a Bradley-Terry fit over all matches, shown on the Elo scale, with a
// percentile bootstrap over matches for the interval. Pure and synchronous: ratings are computed on request and
// cached in memory, never stored, so the same matches must always give the same table.

/** `a` or `b` won, `tie` is half a win each, `both-bad` means neither piece was acceptable and is not rated. */
export const MATCH_RESULTS = ['a', 'b', 'tie', 'both-bad'] as const;
export type MatchResult = (typeof MATCH_RESULTS)[number];

export interface Match {
  a: string;
  b: string;
  result: MatchResult;
}

/** The Elo scale's start: an id without rated matches, or one that won exactly as often as the anchor, sits here. */
export const RATING_START = 1500;
/** The Elo scale: 400 points mean ten-to-one odds of winning. */
export const RATING_SCALE = 400;

/**
 * Virtual ties every id plays against a fixed 1500 anchor. Without them an id that never lost has an infinite
 * maximum-likelihood strength, and the scale has no fixed point. Two ties weigh as much as two real matches, so a
 * handful of real matches already outweighs the prior, while an undefeated id stays finite.
 */
export const PRIOR_TIES = 2;

/**
 * The fit stops after this many Newton steps even when it has not converged, and then reports
 * `converged: false`. Newton with a line search needs a handful of steps on a concave problem like this one, so a
 * hundred only runs out when something is badly wrong.
 */
export const MAX_ITERATIONS = 100;

/**
 * The fit has converged when a step moved no rating by more than this many Elo points. Newton converges
 * quadratically, so the last step is about the remaining error: a millionth of a point, far below the whole points
 * the UI shows, costs one step more than a coarser tolerance.
 */
export const CONVERGENCE_TOLERANCE_ELO = 1e-6;

/** Armijo constant of the line search: a step must gain at least this share of the gain its slope promises. */
const ARMIJO = 1e-4;
/** Halvings of a step before the line search gives up; by then the step is far below the tolerance. */
const MAX_HALVINGS = 60;
/** Conjugate gradients stop once the residual is this share of the gradient; an inexact step costs only a step more. */
const CG_TOLERANCE = 1e-10;

/**
 * Bootstrap resamples per table, the usual count for percentile intervals. The ends still move between seeds: in a
 * league of 50 ids and 500 matches, by up to 46 points for an id with few matches (intervals there are ~330 points
 * wide). That is one reason the seed is fixed.
 */
export const BOOTSTRAP_SAMPLES = 1000;
/** The default seed, so two requests over the same matches give the same intervals. */
export const BOOTSTRAP_SEED = 1;
/** The interval is the central 95 % of the bootstrap ratings. */
export const INTERVAL_LEVEL = 0.95;

export interface RatingOptions {
  /** Bootstrap resamples, a whole number of at least 1. Default `BOOTSTRAP_SAMPLES`. */
  samples?: number;
  /** Seed of the bootstrap's random source, a 32-bit unsigned integer. Default `BOOTSTRAP_SEED`. */
  seed?: number;
}

export interface RatedId {
  id: string;
  /** Elo-scale rating from the fit over all rated matches. */
  rating: number;
  /**
   * Lower and upper end of the 95 % percentile bootstrap interval. Not always around `rating`: when the resamples
   * shift one way (a hub that beat many ids once each, some of whom drop out of a resample), both ends can sit
   * on one side of it.
   */
  low: number;
  high: number;
  wins: number;
  losses: number;
  ties: number;
  /** Rated matches: wins, losses and ties. An id with 0 sits at 1500 from the prior alone. */
  rated: number;
  bothBad: number;
  /** Share of all this id's matches, both-bad included, that were both-bad; 0 for an id without matches. */
  bothBadRate: number;
}

export interface RatingTable {
  /** Highest rating first, then by id. */
  ratings: RatedId[];
  matches: number;
  ratedMatches: number;
  bothBadMatches: number;
  samples: number;
  seed: number;
  /** False when the full fit or any bootstrap fit hit `MAX_ITERATIONS`. */
  converged: boolean;
}

const ELO_PER_LN = RATING_SCALE / Math.LN10;
const FLIPPED: Record<MatchResult, MatchResult> = {
  a: 'b',
  b: 'a',
  tie: 'tie',
  'both-bad': 'both-bad',
};

/** The rated matches as id indices; `winner` is 0 for i, 1 for j and 0.5 for a tie. */
interface IndexedMatch {
  i: number;
  j: number;
  winner: number;
}

/**
 * Bradley-Terry sufficient statistics: each id's wins (ties as halves, the prior's virtual ties included) and the
 * games played per pair of ids.
 */
interface Problem {
  wins: Float64Array;
  first: Int32Array;
  second: Int32Array;
  games: Float64Array;
}

/** Rate ids from arena matches. Throws on a malformed match or option. */
export function rateMatches(matches: readonly Match[], options: RatingOptions = {}): RatingTable {
  const samples = options.samples ?? BOOTSTRAP_SAMPLES;
  const seed = options.seed ?? BOOTSTRAP_SEED;
  if (!Number.isInteger(samples) || samples < 1) {
    throw new RangeError(`samples must be a whole number of at least 1, got ${samples}`);
  }
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffff_ffff) {
    throw new RangeError(`seed must be a 32-bit unsigned integer, got ${seed}`);
  }

  const canonical = matches.map(canonicalMatch).sort(compareMatches);
  const ids = [...new Set(canonical.flatMap((m) => [m.a, m.b]))].sort(compareStrings);
  const index = new Map(ids.map((id, k) => [id, k]));

  const counts = ids.map(() => ({ wins: 0, losses: 0, ties: 0, bothBad: 0 }));
  const rated: IndexedMatch[] = [];
  for (const m of canonical) {
    const i = index.get(m.a)!;
    const j = index.get(m.b)!;
    const ci = counts[i]!;
    const cj = counts[j]!;
    if (m.result === 'both-bad') {
      ci.bothBad++;
      cj.bothBad++;
      continue;
    }
    if (m.result === 'a') {
      ci.wins++;
      cj.losses++;
    } else if (m.result === 'b') {
      ci.losses++;
      cj.wins++;
    } else {
      ci.ties++;
      cj.ties++;
    }
    rated.push({ i, j, winner: m.result === 'a' ? 0 : m.result === 'b' ? 1 : 0.5 });
  }

  const full = fit(problemOf(ids.length, rated), new Float64Array(ids.length));
  let converged = full.converged;

  // Rows are resamples, columns ids. Without rated matches every resample is the prior alone: 1500 for all.
  const boot = new Float64Array(samples * ids.length).fill(RATING_START);
  if (rated.length > 0) {
    const random = mulberry32(seed);
    const resample: IndexedMatch[] = new Array<IndexedMatch>(rated.length);
    for (let s = 0; s < samples; s++) {
      for (let k = 0; k < rated.length; k++) {
        resample[k] = rated[Math.floor(random() * rated.length)]!;
      }
      // Starting at the full fit makes each bootstrap fit converge in a few steps.
      const result = fit(problemOf(ids.length, resample), full.theta.slice());
      converged &&= result.converged;
      for (let k = 0; k < ids.length; k++) boot[s * ids.length + k] = toElo(result.theta[k]!);
    }
  }

  const tail = (1 - INTERVAL_LEVEL) / 2;
  const column = new Float64Array(samples);
  const ratings = ids.map((id, k): RatedId => {
    for (let s = 0; s < samples; s++) column[s] = boot[s * ids.length + k]!;
    column.sort();
    const c = counts[k]!;
    const ratedCount = c.wins + c.losses + c.ties;
    const all = ratedCount + c.bothBad;
    return {
      id,
      rating: toElo(full.theta[k]!),
      low: quantile(column, tail),
      high: quantile(column, 1 - tail),
      wins: c.wins,
      losses: c.losses,
      ties: c.ties,
      rated: ratedCount,
      bothBad: c.bothBad,
      bothBadRate: all === 0 ? 0 : c.bothBad / all,
    };
  });
  ratings.sort((x, y) => y.rating - x.rating || compareStrings(x.id, y.id));

  return {
    ratings,
    matches: canonical.length,
    ratedMatches: rated.length,
    bothBadMatches: canonical.length - rated.length,
    samples,
    seed,
    converged,
  };
}

/**
 * Puts the smaller id on side `a` and flips the result to match, so the side a match was shown on changes nothing,
 * and sorting makes the table independent of the order the matches came in. Both matter for the bootstrap, which
 * draws matches by position.
 */
function canonicalMatch(m: Match): Match {
  if (typeof m.a !== 'string' || m.a === '' || typeof m.b !== 'string' || m.b === '') {
    throw new TypeError('a match needs two non-empty ids');
  }
  if (m.a === m.b) throw new RangeError(`a match needs two different ids, got ${m.a} twice`);
  if (!MATCH_RESULTS.includes(m.result)) {
    throw new RangeError(`unknown match result ${String(m.result)}`);
  }
  return m.a < m.b
    ? { a: m.a, b: m.b, result: m.result }
    : { a: m.b, b: m.a, result: FLIPPED[m.result] };
}

function compareStrings(x: string, y: string): number {
  return x < y ? -1 : x > y ? 1 : 0;
}

function compareMatches(x: Match, y: Match): number {
  return compareStrings(x.a, y.a) || compareStrings(x.b, y.b) || compareStrings(x.result, y.result);
}

function problemOf(n: number, matches: readonly IndexedMatch[]): Problem {
  const wins = new Float64Array(n).fill(PRIOR_TIES / 2);
  const pairs = new Map<number, number>();
  for (const { i, j, winner } of matches) {
    wins[i]! += 1 - winner;
    wins[j]! += winner;
    const key = i * n + j;
    pairs.set(key, (pairs.get(key) ?? 0) + 1);
  }
  const first = new Int32Array(pairs.size);
  const second = new Int32Array(pairs.size);
  const games = new Float64Array(pairs.size);
  let p = 0;
  for (const [key, count] of pairs) {
    first[p] = Math.floor(key / n);
    second[p] = key % n;
    games[p] = count;
    p++;
  }
  return { wins, first, second, games };
}

/**
 * The prior-weighted Bradley-Terry log-likelihood in log-strengths θ (rating = 1500 + 400·θ/ln 10), the anchor at
 * θ = 0: Σ_i W_i·θ_i − Σ_pairs n_ij·ln(e^θi + e^θj) − Σ_i PRIOR_TIES·ln(e^θi + 1).
 */
function logLikelihood(problem: Problem, theta: Float64Array): number {
  const { wins, first, second, games } = problem;
  let value = 0;
  for (let i = 0; i < theta.length; i++) {
    value += wins[i]! * theta[i]! - PRIOR_TIES * logSumExp(theta[i]!, 0);
  }
  for (let p = 0; p < games.length; p++) {
    value -= games[p]! * logSumExp(theta[first[p]!]!, theta[second[p]!]!);
  }
  return value;
}

/**
 * Maximises the log-likelihood with Newton's method and a backtracking line search. The function is strictly
 * concave (the prior adds curvature to every id), so this always reaches the one maximum, in a handful of steps.
 * Hunter's MM algorithm, the textbook choice, needed 11,528 sweeps to reach this tolerance for one id with 200
 * wins and no loss. Each Newton step is solved by conjugate gradients on the sparse system, so a step costs
 * about (ids + pairs) per CG iteration instead of a dense n³ solve (a dense solve took 19 s for 200 ids).
 */
function fit(problem: Problem, theta: Float64Array): { theta: Float64Array; converged: boolean } {
  const n = theta.length;
  const { wins, first, second, games } = problem;
  const gradient = new Float64Array(n);
  const diagonal = new Float64Array(n);
  const coupling = new Float64Array(games.length);
  const trial = new Float64Array(n);
  let value = logLikelihood(problem, theta);

  for (let iteration = 0; iteration < MAX_ITERATIONS; iteration++) {
    // The gradient, and the negated Hessian as a diagonal plus one coupling per pair: a weighted graph Laplacian
    // plus the prior's positive diagonal, so it is symmetric positive definite.
    for (let i = 0; i < n; i++) {
      const s = sigmoid(theta[i]!);
      gradient[i] = wins[i]! - PRIOR_TIES * s;
      diagonal[i] = PRIOR_TIES * s * (1 - s);
    }
    for (let p = 0; p < games.length; p++) {
      const i = first[p]!;
      const j = second[p]!;
      const s = sigmoid(theta[i]! - theta[j]!);
      gradient[i]! -= games[p]! * s;
      gradient[j]! -= games[p]! * (1 - s);
      const c = games[p]! * s * (1 - s);
      coupling[p] = c;
      diagonal[i]! += c;
      diagonal[j]! += c;
    }
    const step = conjugateGradient(diagonal, first, second, coupling, gradient);

    let slope = 0;
    let largest = 0;
    for (let i = 0; i < n; i++) {
      slope += gradient[i]! * step[i]!;
      largest = Math.max(largest, Math.abs(step[i]!));
    }
    let t = 1;
    let next = tryStep(problem, theta, step, t, trial);
    for (let halving = 0; next < value + ARMIJO * t * slope && halving < MAX_HALVINGS; halving++) {
      t /= 2;
      next = tryStep(problem, theta, step, t, trial);
    }
    // At the maximum, rounding can make even a tiny step look like a loss: nothing is left to gain.
    if (!(next >= value)) {
      return { theta, converged: t * largest * ELO_PER_LN < CONVERGENCE_TOLERANCE_ELO };
    }
    theta.set(trial);
    value = next;
    if (t * largest * ELO_PER_LN < CONVERGENCE_TOLERANCE_ELO) return { theta, converged: true };
  }
  return { theta, converged: false };
}

/** Writes θ + t·step into `trial` and returns its log-likelihood. */
function tryStep(
  problem: Problem,
  theta: Float64Array,
  step: Float64Array,
  t: number,
  trial: Float64Array,
): number {
  for (let i = 0; i < theta.length; i++) trial[i] = theta[i]! + t * step[i]!;
  return logLikelihood(problem, trial);
}

/**
 * Solves A·x = b with Jacobi-preconditioned conjugate gradients, where A has `diagonal` on its diagonal and
 * −coupling[p] at (first[p], second[p]) and its mirror. Starting from zero, every iterate is an ascent direction
 * for the line search even if the loop stops early.
 */
function conjugateGradient(
  diagonal: Float64Array,
  first: Int32Array,
  second: Int32Array,
  coupling: Float64Array,
  b: Float64Array,
): Float64Array {
  const n = b.length;
  const x = new Float64Array(n);
  const r = Float64Array.from(b);
  const z = new Float64Array(n);
  const d = new Float64Array(n);
  const ad = new Float64Array(n);
  let target = 0;
  for (let i = 0; i < n; i++) target = Math.max(target, Math.abs(b[i]!));
  target *= CG_TOLERANCE;

  let rz = 0;
  for (let i = 0; i < n; i++) {
    z[i] = r[i]! / diagonal[i]!;
    d[i] = z[i]!;
    rz += r[i]! * z[i]!;
  }
  for (let iteration = 0; iteration < 2 * n + 10; iteration++) {
    let residual = 0;
    for (let i = 0; i < n; i++) residual = Math.max(residual, Math.abs(r[i]!));
    if (residual <= target) break;

    for (let i = 0; i < n; i++) ad[i] = diagonal[i]! * d[i]!;
    for (let p = 0; p < coupling.length; p++) {
      const i = first[p]!;
      const j = second[p]!;
      ad[i]! -= coupling[p]! * d[j]!;
      ad[j]! -= coupling[p]! * d[i]!;
    }
    let curvature = 0;
    for (let i = 0; i < n; i++) curvature += d[i]! * ad[i]!;
    const alpha = rz / curvature;
    let next = 0;
    for (let i = 0; i < n; i++) {
      x[i]! += alpha * d[i]!;
      r[i]! -= alpha * ad[i]!;
      z[i] = r[i]! / diagonal[i]!;
      next += r[i]! * z[i]!;
    }
    const beta = next / rz;
    rz = next;
    for (let i = 0; i < n; i++) d[i] = z[i]! + beta * d[i]!;
  }
  return x;
}

function sigmoid(x: number): number {
  if (x >= 0) return 1 / (1 + Math.exp(-x));
  const e = Math.exp(x);
  return e / (1 + e);
}

function logSumExp(x: number, y: number): number {
  const top = Math.max(x, y);
  return top + Math.log1p(Math.exp(-Math.abs(x - y)));
}

function toElo(theta: number): number {
  return RATING_START + theta * ELO_PER_LN;
}

/** Linear interpolation between order statistics (R's type 7); `sorted` is ascending and not empty. */
function quantile(sorted: Float64Array, q: number): number {
  const position = (sorted.length - 1) * q;
  const below = Math.floor(position);
  const above = Math.min(below + 1, sorted.length - 1);
  return sorted[below]! + (sorted[above]! - sorted[below]!) * (position - below);
}

/** mulberry32: a small, fast 32-bit PRNG. Good enough for resampling and the same on every platform. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
