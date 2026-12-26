// How much a frame looks like the sample: the Pearson correlation of two coarse luminance grids, the frame's and
// the scene's (input/samples.ts) as the piece may have placed it. At 32 columns a cell spans several glyphs, so
// an ASCII rendering's glyph density stands in for the sample's brightness. A piece may draw dark glyphs on a
// light ground, so the sign does not matter: |r| counts.
import {
  sampleCorrelationTimes,
  sceneRgb,
  SCENE_ASPECT,
  type SampleKind,
} from '../../input/samples.ts';
import type { RgbImage } from '../pixels.ts';

export const GRID_COLUMNS = 32;
/** Scene samples per cell side when the reference grid is drawn. */
const SUPERSAMPLE = 3;

const luma = (r: number, g: number, b: number) => 0.299 * r + 0.587 * g + 0.114 * b;

export function gridRows(width: number, height: number): number {
  return Math.max(8, Math.round((GRID_COLUMNS * height) / width));
}

/** Mean luminance (0-255) of each cell of a `cols` x `rows` grid over the image, row by row. */
export function lumaGrid(img: RgbImage, cols: number, rows: number): Float64Array {
  const sums = new Float64Array(cols * rows);
  const counts = new Float64Array(cols * rows);
  const { width, height, data } = img;
  for (let y = 0; y < height; y++) {
    const row = Math.min(rows - 1, Math.floor((y * rows) / height));
    for (let x = 0; x < width; x++) {
      const cell = row * cols + Math.min(cols - 1, Math.floor((x * cols) / width));
      const i = (y * width + x) * 3;
      sums[cell]! += luma(data[i]!, data[i + 1]!, data[i + 2]!);
      counts[cell]! += 1;
    }
  }
  for (let c = 0; c < sums.length; c++) sums[c] = counts[c] ? sums[c]! / counts[c]! : 0;
  return sums;
}

/** Pearson's r; null when either grid is flat, where a correlation means nothing. */
export function pearson(a: Float64Array, b: Float64Array): number | null {
  const n = a.length;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i++) {
    ma += a[i]!;
    mb += b[i]!;
  }
  ma /= n;
  mb /= n;
  let cov = 0;
  let va = 0;
  let vb = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i]! - ma;
    const db = b[i]! - mb;
    cov += da * db;
    va += da * da;
    vb += db * db;
  }
  // Below one grey level of spread the grid is flat.
  if (va / n < 1 || vb / n < 1) return null;
  return cov / Math.sqrt(va * vb);
}

/** Where a piece may have put the sample, as a rectangle in 0-1 of the viewport. */
export interface Fit {
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The placements a piece is likely to choose: stretched over the viewport, contained or covering at the sample's
 * aspect, and contained with a margin. In a 16:9 viewport the first three are the same.
 */
export function fits(viewport: { width: number; height: number }): Fit[] {
  const va = viewport.width / viewport.height;
  const centred = (name: string, w: number, h: number): Fit => ({
    name,
    x: (1 - w) / 2,
    y: (1 - h) / 2,
    width: w,
    height: h,
  });
  // Width and height of the sample's rectangle as shares of the viewport's.
  const contain = va > SCENE_ASPECT ? [SCENE_ASPECT / va, 1] : [1, va / SCENE_ASPECT];
  const cover = va > SCENE_ASPECT ? [1, va / SCENE_ASPECT] : [SCENE_ASPECT / va, 1];
  const all = [
    centred('stretch', 1, 1),
    centred('contain', contain[0]!, contain[1]!),
    centred('cover', cover[0]!, cover[1]!),
    centred('contain-80', contain[0]! * 0.8, contain[1]! * 0.8),
  ];
  const seen = new Set<string>();
  return all.filter((f) => {
    const key = [f.x, f.y, f.width, f.height].map((n) => n.toFixed(4)).join();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The scene's luminance grid at `t`, placed by `fit`; outside the sample is black. */
export function referenceGrid(fit: Fit, t: number, cols: number, rows: number): Float64Array {
  const grid = new Float64Array(cols * rows);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      let sum = 0;
      for (let sy = 0; sy < SUPERSAMPLE; sy++) {
        for (let sx = 0; sx < SUPERSAMPLE; sx++) {
          const px = (c + (sx + 0.5) / SUPERSAMPLE) / cols;
          const py = (r + (sy + 0.5) / SUPERSAMPLE) / rows;
          const u = (px - fit.x) / fit.width;
          const v = (py - fit.y) / fit.height;
          if (u < 0 || u >= 1 || v < 0 || v >= 1) continue;
          const [red, green, blue] = sceneRgb(u, v, t);
          sum += luma(red, green, blue);
        }
      }
      grid[r * cols + c] = sum / (SUPERSAMPLE * SUPERSAMPLE);
    }
  }
  return grid;
}

export interface Correlation {
  /** The largest |r| over every placement and scene time; 0 when the frame is flat. */
  r: number;
  fit: string | null;
  sceneTimeS: number | null;
}

const references = new Map<string, Float64Array>();

/** How closely a frame matches the `kind` sample, at the best placement and scene time. */
export function sampleCorrelation(img: RgbImage, kind: SampleKind): Correlation {
  const cols = GRID_COLUMNS;
  const rows = gridRows(img.width, img.height);
  const frame = lumaGrid(img, cols, rows);
  let best: Correlation = { r: 0, fit: null, sceneTimeS: null };
  for (const fit of fits(img)) {
    for (const t of sampleCorrelationTimes(kind)) {
      const key = `${cols}x${rows}:${fit.x},${fit.y},${fit.width},${fit.height}:${t}`;
      let ref = references.get(key);
      if (!ref) {
        ref = referenceGrid(fit, t, cols, rows);
        references.set(key, ref);
      }
      const r = pearson(frame, ref);
      if (r !== null && Math.abs(r) > best.r)
        best = { r: Math.abs(r), fit: fit.name, sceneTimeS: t };
    }
  }
  return best;
}
