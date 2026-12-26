// The run with pointer input for `interaction` (version 2, ADR 0018): INTERACTION_TRIALS trials of a rest window,
// an input window and a settle time, then one more rest window. Every window is INTERACTION_WINDOW_MS long and ends
// INTERACTION_WINDOW_MS after the screenshot that starts it, so a slow screenshot shifts the timeline but leaves
// rest and input windows the same length. The rule compares the input windows with the rest windows.
//
// The settle time lets a reaction die down before the next rest window: a rest window that still shows the last
// click's ripple counts against the piece. The shortest of INTERACTION_SETTLES_MS keeps an effect of up to 1.8 s
// after a click INTERACTION_REACT_MS before the input window ends out of the next rest window. The settle times are
// uneven so a piece that pulses by itself does not meet every input window at the same phase of its pulse. The
// timeline takes INTERACTION_RUN_MS (19.35 s) after the load event when no screenshot is late, against the 5 s of
// version 1; the run's time budget (input-budget.ts) starts from it.
//
// The screenshots stay PNGs until the run is over: decoding one 1280x720 still takes tens of ms, which would come
// out of the time for pointer moves in the window that starts with it. Only each window's changed share is kept.
import {
  INTERACTION_FIRST_MS,
  INTERACTION_REACT_MS,
  INTERACTION_SETTLES_MS,
  INTERACTION_TRIALS,
  INTERACTION_WINDOW_MS,
  type CheckPlan,
} from '@artscii/shared/checks';
import { CaptureError } from '../../harness/session.ts';
import { driveSegment, MOVE_INTERVAL_MS } from '../../input/pointer.ts';
import { clip, round, type InteractionEvidence, type Missing } from '../evidence.ts';
import { until, type InputRun, type OpenInputRun } from '../input-run.ts';
import { changedShare, decodePng } from '../pixels.ts';

interface Shot {
  atMs: number;
  png: Buffer;
}

async function shotAt(run: InputRun, plannedMs: number): Promise<Shot> {
  await until(run.loadedAt + plannedMs);
  const atMs = Math.floor(performance.now() - run.loadedAt);
  return { atMs, png: await run.page.screenshot({ type: 'png' }) };
}

export async function collectInteraction(
  open: OpenInputRun,
  plan: CheckPlan,
): Promise<InteractionEvidence | Missing> {
  let run;
  try {
    run = await open();
  } catch (error) {
    if (error instanceof CaptureError) return { missing: clip(error.message) };
    throw error;
  }
  const taken: { kind: 'rest' | 'input'; from: Shot; to: Shot }[] = [];
  const segments: InteractionEvidence['segments'] = [];
  let exceptions: number;
  try {
    let last = await shotAt(run, INTERACTION_FIRST_MS);
    const closeWindow = async (kind: 'rest' | 'input') => {
      const next = await shotAt(run, last.atMs + INTERACTION_WINDOW_MS);
      taken.push({ kind, from: last, to: next });
      last = next;
    };
    for (let trial = 0; trial < INTERACTION_TRIALS; trial++) {
      if (trial > 0) last = await shotAt(run, last.atMs + INTERACTION_SETTLES_MS[trial - 1]!);
      await closeWindow('rest');
      // Moves along the next part of the path, then a click INTERACTION_REACT_MS before the window's last still,
      // so a piece that answers a little late still shows it in this window. When the screenshot that opened the
      // window was late (a heavy frame), the input still gets a move and a click, but never past the window's end:
      // an input window longer than the rest windows would favour a piece that only moves by itself.
      const windowEnd = run.loadedAt + last.atMs + INTERACTION_WINDOW_MS;
      const endAt = Math.min(
        windowEnd - MOVE_INTERVAL_MS,
        Math.max(windowEnd - INTERACTION_REACT_MS, performance.now() + 3 * MOVE_INTERVAL_MS),
      );
      run.inputSent();
      segments.push(await driveSegment(run.page, plan.viewport, trial, endAt));
      await closeWindow('input');
    }
    last = await shotAt(run, last.atMs + INTERACTION_SETTLES_MS[INTERACTION_TRIALS - 1]!);
    await closeWindow('rest');
    exceptions = run.exceptions();
  } finally {
    await run.close();
  }
  // A rest window ends with the still its input window starts with: decode each still once.
  const decoded = new Map<Shot, ReturnType<typeof decodePng>>();
  const image = (s: Shot) => {
    let img = decoded.get(s);
    if (!img) decoded.set(s, (img = decodePng(s.png)));
    return img;
  };
  const windows = taken.map((w) => ({
    kind: w.kind,
    fromMs: w.from.atMs,
    toMs: w.to.atMs,
    changed: round(changedShare(image(w.from), image(w.to)), 5),
  }));
  return { windows, segments, exceptions };
}
