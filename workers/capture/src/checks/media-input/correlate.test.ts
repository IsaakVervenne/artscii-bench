import { describe, expect, it } from 'vitest';
import { renderScene } from '../../input/samples.ts';
import { rect, solid } from '../test-images.ts';
import { fits, lumaGrid, pearson, sampleCorrelation } from './correlate.ts';

describe('sample correlation', () => {
  it('averages luminance per cell and refuses a flat grid', () => {
    const img = rect(solid(4, 2, [0, 0, 0]), 0, 0, 2, 2, [255, 255, 255]);
    expect([...lumaGrid(img, 2, 1)]).toEqual([255, 0]);
    expect(pearson(lumaGrid(solid(8, 8, [9, 9, 9]), 4, 4), lumaGrid(img, 4, 4))).toBeNull();
  });

  it('places the sample stretched, contained, covering or with a margin', () => {
    expect(fits({ width: 1280, height: 720 }).map((f) => f.name)).toEqual([
      'stretch',
      'contain-80',
    ]);
    const portrait = fits({ width: 1080, height: 1920 });
    expect(portrait.map((f) => f.name)).toEqual(['stretch', 'contain', 'cover', 'contain-80']);
    const contain = portrait.find((f) => f.name === 'contain')!;
    expect(contain.width).toBe(1);
    expect(contain.height).toBeCloseTo((1080 / 1920) * (9 / 16), 6);
  });

  it('finds the scene at any size, placement and video time, and not in a centred piece', () => {
    expect(sampleCorrelation(renderScene(1280, 720, 0), 'image').r).toBeGreaterThan(0.99);
    const atTwo = sampleCorrelation(renderScene(320, 180, 2), 'video');
    expect(atTwo).toMatchObject({ sceneTimeS: 2 });
    expect(atTwo.r).toBeGreaterThan(0.99);
    // The disc has swung away from where the still has it.
    expect(sampleCorrelation(renderScene(320, 180, 2), 'image').r).toBeLessThan(0.8);

    // Contained in a portrait viewport, between black bars.
    const portrait = solid(360, 640, [0, 0, 0]);
    const scene = renderScene(360, 203, 0);
    portrait.data.set(scene.data, ((640 - 203) >> 1) * 360 * 3);
    expect(sampleCorrelation(portrait, 'image')).toMatchObject({ fit: 'contain' });

    const centred = rect(solid(640, 360, [5, 5, 10]), 220, 80, 200, 200, [255, 255, 255]);
    expect(sampleCorrelation(centred, 'image').r).toBeLessThan(0.3);
    expect(sampleCorrelation(solid(64, 36, [40, 40, 40]), 'image')).toEqual({
      r: 0,
      fit: null,
      sceneTimeS: null,
    });
  });
});
