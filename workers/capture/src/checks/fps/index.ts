// `fps`: requestAnimationFrame callbacks per second at the main viewport, counted in the page
// by fps/counter.page.js over a window with no screenshot and the glyph hooks off. A warning at most: the
// capture container renders without a GPU, so the number belongs to `measured_on`, not to the piece alone.
import { FPS_WARN_BELOW } from '@artscii/shared/checks';
import { isMissing, outcome, round, type RuntimeCheck } from '../evidence.ts';

export const fps: RuntimeCheck = (e) => {
  if (isMissing(e.fps)) return outcome('fps', 'warn', null, { missing: e.fps.missing });
  const value = e.fps.ms > 0 ? (e.fps.frames * 1000) / e.fps.ms : 0;
  return outcome('fps', value >= FPS_WARN_BELOW ? 'pass' : 'warn', round(value, 1), {
    frames: e.fps.frames,
    windowMs: round(e.fps.ms, 0),
    fromMs: e.fps.startAtMs,
    viewport: `${e.plan.viewport.width}x${e.plan.viewport.height}`,
    threshold: FPS_WARN_BELOW,
    note: 'Measured on the capture host without a GPU; compare only numbers from the same measured_on.',
  });
};
