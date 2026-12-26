// `renders`: the stills at the first and last planned time (1 s and 5 s) must not be blank.
//
// A page that Chromium reports gone before the last still (its renderer crashed, on load or seconds in) did not
// render through the window: `fail`, with the reason naming the crash and the stills taken before it. Unlike a crash
// under input (a warn), nothing the worker did set it off: the piece ran by itself, as it does for a viewer. The
// details carry the capture host's memory at the crash (host-memory.ts), since its own memory pressure looks the same.
import { RENDERS_MIN_STDDEV } from '@artscii/shared/checks';
import { outcome, round, stillsCutShort, type RuntimeCheck } from '../evidence.ts';
import { HOST_CRASH_NOTE } from '../host-memory.ts';
import { rgbStdDev } from '../pixels.ts';

export const renders: RuntimeCheck = (e) => {
  const crashed = stillsCutShort(e);
  if (crashed !== null) {
    return outcome('renders', 'fail', null, {
      crashed,
      planned: e.plan.stillTimesMs.length,
      stills: e.stills.map((s) => ({ atMs: s.atMs, stddev: round(rgbStdDev(s.image), 2) })),
      threshold: RENDERS_MIN_STDDEV,
      // Set whenever `crashed` is: a crash the capture host caused fails the piece too, so say how to tell.
      ...(e.mainGone ? { host: e.mainGone.host, note: HOST_CRASH_NOTE } : {}),
    });
  }
  const first = e.stills[0]!;
  const last = e.stills.at(-1)!;
  const stddev = [rgbStdDev(first.image), rgbStdDev(last.image)];
  const shown = stddev.filter((s) => s >= RENDERS_MIN_STDDEV).length;
  const status = shown === 2 ? 'pass' : shown === 1 ? 'warn' : 'fail';
  return outcome('renders', status, round(Math.min(...stddev), 2), {
    stills: [first, last].map((s, i) => ({ atMs: s.atMs, stddev: round(stddev[i]!, 2) })),
    threshold: RENDERS_MIN_STDDEV,
    ...(status === 'warn' ? { note: 'one of the two stills is blank' } : {}),
  });
};
