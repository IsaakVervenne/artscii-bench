// `colour`: distinct hues across the stills; a warning when the piece is monochrome. The value is
// the smallest arc of the hue wheel holding every hue the piece uses, so a full rainbow is 360 and one green 10.
import { outcome, round, stillsCutShort, type RuntimeCheck } from '../evidence.ts';
import { hueReport } from '../pixels.ts';

export const colour: RuntimeCheck = (e) => {
  // The page went away before the last still: `renders` fails it; this one was not measured.
  const crashed = stillsCutShort(e);
  if (crashed !== null) return outcome('colour', 'warn', null, { missing: crashed });
  const report = hueReport(e.stills.map((s) => s.image));
  return outcome('colour', report.monochrome ? 'warn' : 'pass', report.spanDeg, {
    families: report.families,
    colouredShare: round(report.colouredShare, 4),
    hues: report.hues,
  });
};
