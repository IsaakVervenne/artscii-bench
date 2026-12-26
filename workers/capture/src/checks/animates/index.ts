// `animates`: the mean share of pixels that change between consecutive stills. n/a for the
// static tier, which the server records from the plan's skip list.
import { ANIMATES_MIN_CHANGED_SHARE } from '@artscii/shared/checks';
import { outcome, round, stillsCutShort, type RuntimeCheck } from '../evidence.ts';
import { changedShare } from '../pixels.ts';

export const animates: RuntimeCheck = (e) => {
  // The page went away before the last still: `renders` fails it; this one was not measured.
  const crashed = stillsCutShort(e);
  if (crashed !== null) return outcome('animates', 'warn', null, { missing: crashed });
  const pairs: { fromMs: number; toMs: number; changed: number }[] = [];
  for (let i = 1; i < e.stills.length; i++) {
    const a = e.stills[i - 1]!;
    const b = e.stills[i]!;
    pairs.push({ fromMs: a.atMs, toMs: b.atMs, changed: round(changedShare(a.image, b.image), 5) });
  }
  const mean = pairs.reduce((s, p) => s + p.changed, 0) / pairs.length;
  return outcome('animates', mean >= ANIMATES_MIN_CHANGED_SHARE ? 'pass' : 'fail', round(mean, 5), {
    pairs,
    threshold: ANIMATES_MIN_CHANGED_SHARE,
  });
};
