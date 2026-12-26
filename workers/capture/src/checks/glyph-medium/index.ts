// `glyph-medium`: is the subject drawn with glyphs? The hooks in hooks.page.js estimate, per
// visible canvas, the area drawn as text, as shapes, as images, as effects (shapes under blur or an additive
// blend) and as background; DOM text and SVG shapes are measured at the readout. Effects and background are left
// out, so glow arcs around glyphs pass and a piece drawn with arcs fails.
//
// What it cannot see makes it warn, never pass: WebGL or a worker drawing the canvas, bitmaps from a worker,
// child frames (an about:blank frame hands a page unhooked prototypes), and a page that drew nothing the hooks
// saw. ADR 0014 lists what a hostile page can still do.
import { GLYPH_FAIL_BELOW, GLYPH_WARN_BELOW } from '@artscii/shared/checks';
import { clip, isMissing, outcome, round, type RuntimeCheck } from '../evidence.ts';

export const glyphMedium: RuntimeCheck = (e) => {
  if (isMissing(e.glyph))
    return outcome('glyph-medium', 'warn', null, { missing: e.glyph.missing });
  const g = e.glyph;
  let text = g.dom.text;
  let shape = g.dom.shape;
  let image = g.dom.image;
  let effect = 0;
  const reasons = new Set<string>();
  for (const c of g.canvases) {
    const subject = c.text + c.shape + c.image;
    if (subject > 0) {
      text += (c.displayArea * c.text) / subject;
      shape += (c.displayArea * c.shape) / subject;
      image += (c.displayArea * c.image) / subject;
    }
    const all = subject + c.effect + c.background;
    if (all > 0) effect += (c.displayArea * c.effect) / all;
    for (const r of c.unverified) reasons.add(r);
  }
  if (e.framesAttached > 0) reasons.add(`${e.framesAttached} child frame(s), outside the hooks`);
  const subject = text + shape + image;
  const share = subject > 0 ? text / subject : null;
  const details = {
    areas: {
      text: round(text, 0),
      shape: round(shape, 0),
      image: round(image, 0),
      effect: round(effect, 0),
    },
    canvases: g.canvases.length,
    drawingCalls: g.ops,
    // The reasons come from the page's readout: a few, clipped, like every other page text.
    unverified: [...reasons].slice(0, 20).map((r) => clip(r, 120)),
    windowMs: e.plan.glyphWindowMs,
    thresholds: { fail: GLYPH_FAIL_BELOW, warn: GLYPH_WARN_BELOW },
  };
  if (share === null) {
    return outcome('glyph-medium', 'warn', null, {
      ...details,
      note: 'The hooks saw no subject drawn; it may be drawn where they cannot look.',
    });
  }
  const status =
    share < GLYPH_FAIL_BELOW
      ? 'fail'
      : share < GLYPH_WARN_BELOW || reasons.size > 0
        ? 'warn'
        : 'pass';
  return outcome('glyph-medium', status, round(share, 4), details);
};
