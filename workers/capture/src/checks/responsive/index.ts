// `responsive`: the share of the viewport the content covers, at the main viewport (its last
// still) and in 9:16 portrait. A warning below the threshold at either.
import { RESPONSIVE_WARN_BELOW } from '@artscii/shared/checks';
import { isMissing, outcome, round, stillsCutShort, type RuntimeCheck } from '../evidence.ts';
import { coverage } from '../pixels.ts';

export const responsive: RuntimeCheck = (e) => {
  // The main run's last still was never taken: `renders` fails the piece; this one was not measured.
  const crashed = stillsCutShort(e);
  if (crashed !== null) return outcome('responsive', 'warn', null, { missing: crashed });
  const landscape = coverage(e.stills.at(-1)!.image);
  const size = (v: { width: number; height: number }) => `${v.width}x${v.height}`;
  const shots = [{ viewport: size(e.plan.viewport), ...landscape }];
  if (!isMissing(e.portrait)) {
    shots.push({ viewport: size(e.plan.portraitViewport), ...coverage(e.portrait.image) });
  }
  const value = Math.min(...shots.map((s) => s.share));
  const status = isMissing(e.portrait) || value < RESPONSIVE_WARN_BELOW ? 'warn' : 'pass';
  return outcome('responsive', status, round(value, 4), {
    viewports: shots.map((s) => ({ viewport: s.viewport, share: round(s.share, 4), box: s.box })),
    threshold: RESPONSIVE_WARN_BELOW,
    ...(isMissing(e.portrait) ? { missing: e.portrait.missing } : {}),
  });
};
