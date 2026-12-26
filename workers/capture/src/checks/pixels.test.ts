import { describe, expect, it } from 'vitest';
import { changedShare, coverage, decodePng, hueReport, rgbStdDev } from './pixels.ts';
import { encodePng, rect, solid } from './test-images.ts';

function gradient(width: number, height: number) {
  const img = solid(width, height, [0, 0, 0]);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      img.data.set([(x * 37) & 0xff, (y * 53) & 0xff, (x * y) & 0xff], (y * width + x) * 3);
    }
  }
  return img;
}

describe('decodePng', () => {
  it('decodes RGB and RGBA through every row filter', () => {
    const img = gradient(23, 17);
    for (const alpha of [false, true]) {
      const back = decodePng(encodePng(img, alpha));
      expect(back.width).toBe(23);
      expect(back.height).toBe(17);
      expect(Buffer.from(back.data).equals(Buffer.from(img.data))).toBe(true);
    }
  });

  it('refuses what it cannot read', () => {
    expect(() => decodePng(Buffer.from('not a png at all, not a png at all'))).toThrow(/not a PNG/);
    const png = encodePng(solid(4, 4, [1, 2, 3]));
    png[8 + 8 + 8] = 16; // bit depth in IHDR
    expect(() => decodePng(png)).toThrow(/unsupported PNG/);
  });
});

describe('pixel statistics', () => {
  it('rgbStdDev is 0 for one colour and 127.5 for half black, half white', () => {
    expect(rgbStdDev(solid(10, 10, [40, 50, 60]))).toBe(0);
    expect(rgbStdDev(rect(solid(10, 10, [0, 0, 0]), 0, 0, 10, 5, [255, 255, 255]))).toBeCloseTo(
      127.5,
      5,
    );
  });

  it('changedShare counts pixels that moved past the threshold only', () => {
    const a = solid(20, 20, [0, 0, 0]);
    const b = rect(solid(20, 20, [0, 0, 0]), 0, 0, 10, 10, [200, 0, 0]);
    expect(changedShare(a, b)).toBe(0.25);
    expect(changedShare(a, solid(20, 20, [10, 10, 10]))).toBe(0);
    expect(() => changedShare(a, solid(10, 10, [0, 0, 0]))).toThrow(/sizes/);
  });

  it('hueReport tells a monochrome piece from a coloured one', () => {
    const black = (): ReturnType<typeof solid> => solid(50, 50, [0, 0, 0]);
    const green = hueReport([rect(black(), 0, 0, 20, 20, [40, 220, 90])]);
    expect(green).toMatchObject({ families: 1, monochrome: true });

    const two = hueReport([
      rect(rect(black(), 0, 0, 20, 20, [230, 30, 30]), 25, 25, 20, 20, [30, 30, 230]),
    ]);
    expect(two.families).toBe(2);
    expect(two.monochrome).toBe(false);
    expect(two.spanDeg).toBeGreaterThan(60);

    const grey = hueReport([rect(black(), 0, 0, 30, 30, [128, 128, 128])]);
    expect(grey).toMatchObject({ families: 0, monochrome: true, hues: [] });
  });

  it('coverage measures the content box against the border colour', () => {
    const centred = coverage(rect(solid(100, 100, [5, 5, 5]), 10, 10, 80, 80, [250, 250, 250]));
    expect(centred.share).toBeCloseTo(0.64, 5);
    expect(centred.box).toEqual({ x: 10, y: 10, width: 80, height: 80 });
    expect(centred.background).toEqual([5, 5, 5]);

    const band = coverage(rect(solid(100, 100, [0, 0, 0]), 0, 10, 100, 80, [0, 200, 0]));
    expect(band.share).toBeCloseTo(0.8, 5);

    // One stray pixel does not stretch the box.
    const stray = rect(
      rect(solid(100, 100, [0, 0, 0]), 40, 40, 20, 20, [255, 0, 0]),
      99,
      0,
      1,
      1,
      [255, 0, 0],
    );
    expect(coverage(stray).box).toEqual({ x: 40, y: 40, width: 20, height: 20 });

    expect(coverage(solid(30, 30, [9, 9, 9]))).toMatchObject({ share: 0, box: null });
  });
});
