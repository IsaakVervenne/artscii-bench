import { describe, expect, it } from 'vitest';
import {
  errorsReadout,
  fpsReadout,
  glyphReadout,
  MAX_READOUT_CHARS,
  parseReadout,
} from './readouts.ts';

const GLYPH = {
  canvases: [
    {
      displayArea: 100,
      text: 1,
      shape: 2,
      effect: 3,
      image: 4,
      background: 5,
      contextType: '2d',
      unverified: ['webgl context'],
    },
  ],
  dom: { text: 0, shape: 0, image: 0 },
  unverified: { 'webgl context': 1 },
  ops: 7,
  recording: false,
};

describe('in-page readouts', () => {
  it('parses what the page scripts return', () => {
    expect(fpsReadout(parseReadout('{"frames":3,"now":12.5}'))).toEqual({ frames: 3, now: 12.5 });
    expect(
      errorsReadout(
        parseReadout(
          JSON.stringify({
            exceptions: 1,
            rejections: 0,
            messages: ['x'],
            refused: 0,
            refusedUrls: [],
          }),
        ),
      ),
    ).toMatchObject({ exceptions: 1, messages: ['x'] });
    const glyph = glyphReadout(parseReadout(JSON.stringify(GLYPH)));
    expect(glyph.canvases[0]).toMatchObject({ text: 1, unverified: ['webgl context'] });
    expect(glyph).not.toHaveProperty('recording');
  });

  it('refuses a readout that is too long, before parsing it', () => {
    expect(() => parseReadout(MAX_READOUT_CHARS + 5)).toThrow(/over the limit/);
    expect(() => parseReadout(`"${'x'.repeat(MAX_READOUT_CHARS)}"`)).toThrow(/over/);
    expect(() => parseReadout(null)).toThrow(/did not run/);
  });

  it('refuses a readout the piece reshaped', () => {
    // What `Object.prototype.toJSON = () => 'pwned'` makes of every readout.
    expect(() => fpsReadout(parseReadout('"pwned"'))).toThrow(/malformed/);
    expect(() => fpsReadout({ frames: -1, now: 0 })).toThrow(/frames/);
    expect(() => fpsReadout({ frames: '3', now: 0 })).toThrow(/frames/);
    expect(() =>
      errorsReadout({ exceptions: 0, rejections: 0, messages: [1], refused: 0, refusedUrls: [] }),
    ).toThrow(/messages/);
    expect(() =>
      glyphReadout({ ...GLYPH, canvases: [{ ...GLYPH.canvases[0], text: 'a lot' }] }),
    ).toThrow(/text/);
    expect(() =>
      glyphReadout({ ...GLYPH, canvases: new Array(5000).fill(GLYPH.canvases[0]) }),
    ).toThrow(/canvases/);
    expect(() => glyphReadout({ ...GLYPH, dom: null })).toThrow(/dom/);
  });
});
