// `interaction` (version 2, ADR 0018): does the piece react to the pointer? The input run
// (session.ts) alternates rest windows without input and input windows with pointer moves and a click. Every input
// window is set against every rest window; it wins the pair when it changed clearly more pixels. n/a outside the
// interactive tier, which the server records.
//
// Why a rank count within one run: version 1 set one input run against one idle run, so a piece with random bursts
// of its own motion passed whenever the input run happened to catch more of them. Within one run, the piece's own
// randomness (a particle count or palette picked at load) is the same for rest and input windows, and because the
// two kinds alternate, a steady rise or fall of its motion favours neither (a linear rise gives exactly half the
// pairs). For a piece that ignores the pointer the windows are alike, so its input windows win 36 of the 42 pairs
// with a probability of at most 1.75 % (the exact Mann-Whitney tail for 6 against 7; the margin only lowers it).
// A reacting piece loses at most the pairs against one rest window that caught a large burst of its own (6 pairs).
//
// A piece that changes most of its pixels by itself leaves no room to see a reaction: that is a warn, not a fail.
import {
  INTERACTION_MIN_EXTRA_RATIO,
  INTERACTION_MIN_EXTRA_SHARE,
  INTERACTION_PASS_PAIRS,
  INTERACTION_SATURATED_SHARE,
  INTERACTION_TRIALS,
  INTERACTION_WARN_PAIRS,
} from '@artscii/shared/checks';
import { isMissing, outcome, round, type RuntimeCheck } from '../evidence.ts';

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** The input window changed clearly more than the rest window. */
function wins(input: number, rest: number): boolean {
  return input - rest >= Math.max(INTERACTION_MIN_EXTRA_SHARE, INTERACTION_MIN_EXTRA_RATIO * rest);
}

export const interaction: RuntimeCheck = (e) => {
  if (isMissing(e.interaction)) {
    return outcome('interaction', 'warn', null, { missing: e.interaction.missing });
  }
  const { windows, segments, exceptions } = e.interaction;
  const rests = windows.filter((w) => w.kind === 'rest').map((w) => w.changed);
  const inputWindows = windows.filter((w) => w.kind === 'input');
  // An input window counts only when input was actually sent in it.
  const inputs = inputWindows
    .filter((_, i) => segments[i]?.clicked)
    .map((w) => ({
      atMs: w.fromMs,
      changed: w.changed,
      won: rests.filter((r) => wins(w.changed, r)).length,
    }));
  const common = {
    rest: rests,
    input: inputs,
    moves: segments.reduce((s, g) => s + g.moves, 0),
    clicks: segments.filter((g) => g.clicked !== null).length,
    exceptionsDuringInput: exceptions,
  };
  // The tail probabilities behind the thresholds hold for this many windows of each kind, no fewer.
  if (inputs.length < INTERACTION_TRIALS || rests.length < INTERACTION_TRIALS + 1) {
    return outcome('interaction', 'warn', null, {
      ...common,
      missing: `pointer input reached ${inputs.length} of ${INTERACTION_TRIALS} trials`,
    });
  }
  const won = inputs.reduce((s, w) => s + w.won, 0);
  const restMedian = median(rests);
  const saturated = restMedian >= INTERACTION_SATURATED_SHARE;
  const status =
    won >= INTERACTION_PASS_PAIRS
      ? 'pass'
      : won >= INTERACTION_WARN_PAIRS || saturated
        ? 'warn'
        : 'fail';
  return outcome('interaction', status, won, {
    ...common,
    pairs: inputs.length * rests.length,
    needed: INTERACTION_PASS_PAIRS,
    restMedian: round(restMedian, 5),
    ...(status === 'warn' && saturated
      ? {
          saturated: 'the piece changes most of its pixels by itself, so a reaction cannot be told',
        }
      : {}),
  });
};
