// Pixel statistics for the runtime checks that look at stills (`renders`, `animates`, `colour`, `responsive`).
// Chromium's screenshots are 8-bit RGB or RGBA PNGs without interlacing, so a small decoder on node:zlib is
// enough; no image library and no native binary (ADR 0011, point 4).
import { inflateSync } from 'node:zlib';
import { COLOUR_MONOCHROME_SPAN_DEG, PIXEL_DIFF_THRESHOLD } from '@artscii/shared/checks';

/** Three bytes per pixel, row by row; alpha, when the PNG had it, is dropped (screenshots are opaque). */
export interface RgbImage {
  width: number;
  height: number;
  data: Uint8Array;
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Decodes an 8-bit RGB or RGBA, non-interlaced PNG; throws on anything else. */
export function decodePng(png: Buffer): RgbImage {
  if (png.length < 33 || !png.subarray(0, 8).equals(SIGNATURE)) throw new Error('not a PNG');
  let width = 0;
  let height = 0;
  let channels = 0;
  const idat: Buffer[] = [];
  for (let at = 8; at + 8 <= png.length;) {
    const length = png.readUInt32BE(at);
    const type = png.toString('latin1', at + 4, at + 8);
    const body = png.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      const depth = body[8];
      const colour = body[9];
      const interlace = body[12];
      if (depth !== 8 || (colour !== 2 && colour !== 6) || interlace !== 0) {
        throw new Error(
          `unsupported PNG (depth ${depth}, colour type ${colour}, interlace ${interlace})`,
        );
      }
      channels = colour === 2 ? 3 : 4;
    } else if (type === 'IDAT') {
      idat.push(body);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + length;
  }
  if (!width || !height || !channels) throw new Error('PNG without an IHDR chunk');
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  if (raw.length < height * (stride + 1)) throw new Error('PNG data is truncated');

  const rows = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[src + x]!;
      const a = x >= channels ? rows[dst + x - channels]! : 0;
      const b = y > 0 ? rows[dst - stride + x]! : 0;
      const c = x >= channels && y > 0 ? rows[dst - stride + x - channels]! : 0;
      let out: number;
      switch (filter) {
        case 0:
          out = v;
          break;
        case 1:
          out = v + a;
          break;
        case 2:
          out = v + b;
          break;
        case 3:
          out = v + ((a + b) >> 1);
          break;
        case 4:
          out = v + paeth(a, b, c);
          break;
        default:
          throw new Error(`unknown PNG filter ${filter}`);
      }
      rows[dst + x] = out & 0xff;
    }
  }
  if (channels === 3) return { width, height, data: rows };
  const data = new Uint8Array(width * height * 3);
  for (let i = 0, j = 0; i < rows.length; i += 4, j += 3) {
    data[j] = rows[i]!;
    data[j + 1] = rows[i + 1]!;
    data[j + 2] = rows[i + 2]!;
  }
  return { width, height, data };
}

/** The RGB standard deviation (0-255): the root of the mean of the three channels' variances. 0 is one flat colour. */
export function rgbStdDev(img: RgbImage): number {
  const n = img.width * img.height;
  const sum = [0, 0, 0];
  const sq = [0, 0, 0];
  const d = img.data;
  for (let i = 0; i < d.length; i += 3) {
    for (let c = 0; c < 3; c++) {
      const v = d[i + c]!;
      sum[c]! += v;
      sq[c]! += v * v;
    }
  }
  let variance = 0;
  for (let c = 0; c < 3; c++) {
    const mean = sum[c]! / n;
    variance += Math.max(0, sq[c]! / n - mean * mean);
  }
  return Math.sqrt(variance / 3);
}

/** Share of pixels where some channel differs by more than PIXEL_DIFF_THRESHOLD. Sizes must match. */
export function changedShare(a: RgbImage, b: RgbImage): number {
  if (a.width !== b.width || a.height !== b.height) throw new Error('stills of different sizes');
  let changed = 0;
  for (let i = 0; i < a.data.length; i += 3) {
    if (
      Math.abs(a.data[i]! - b.data[i]!) > PIXEL_DIFF_THRESHOLD ||
      Math.abs(a.data[i + 1]! - b.data[i + 1]!) > PIXEL_DIFF_THRESHOLD ||
      Math.abs(a.data[i + 2]! - b.data[i + 2]!) > PIXEL_DIFF_THRESHOLD
    ) {
      changed += 1;
    }
  }
  return changed / (a.width * a.height);
}

/** Hue bins of 10 degrees. */
const HUE_BINS = 36;
/** A pixel has a hue worth counting above this saturation and value (HSV, 0-1). */
const MIN_SATURATION = 0.25;
const MIN_VALUE = 0.2;
/** Coloured pixels must be at least this share of all pixels, or the piece counts as grey. */
const MIN_COLOURED_SHARE = 0.005;
/** A hue bin counts when it holds at least this share of the coloured pixels. */
const MIN_BIN_SHARE = 0.02;

export interface HueReport {
  /** Share of pixels with a hue worth counting. */
  colouredShare: number;
  /** Groups of neighbouring significant 10-degree bins; 0 when nothing is coloured. */
  families: number;
  /** The smallest arc of the hue wheel that holds every significant bin, in degrees. */
  spanDeg: number;
  monochrome: boolean;
  /** Centre hue of each significant bin, for the details. */
  hues: number[];
}

/** Hue statistics over one or more stills of the same piece. */
export function hueReport(images: readonly RgbImage[]): HueReport {
  const bins = new Array<number>(HUE_BINS).fill(0);
  let coloured = 0;
  let total = 0;
  for (const img of images) {
    const d = img.data;
    total += img.width * img.height;
    for (let i = 0; i < d.length; i += 3) {
      const r = d[i]! / 255;
      const g = d[i + 1]! / 255;
      const b = d[i + 2]! / 255;
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const delta = max - min;
      if (max < MIN_VALUE || delta / max < MIN_SATURATION) continue;
      let hue: number;
      if (max === r) hue = ((g - b) / delta) % 6;
      else if (max === g) hue = (b - r) / delta + 2;
      else hue = (r - g) / delta + 4;
      hue = (hue * 60 + 360) % 360;
      bins[Math.min(HUE_BINS - 1, Math.floor(hue / (360 / HUE_BINS)))]! += 1;
      coloured += 1;
    }
  }
  const colouredShare = total ? coloured / total : 0;
  const significant: number[] = [];
  if (colouredShare >= MIN_COLOURED_SHARE) {
    bins.forEach((count, i) => {
      if (count / coloured >= MIN_BIN_SHARE) significant.push(i);
    });
  }
  const step = 360 / HUE_BINS;
  if (significant.length === 0) {
    return { colouredShare, families: 0, spanDeg: 0, monochrome: true, hues: [] };
  }
  // The largest empty gap between neighbouring significant bins, around the wheel; the span is the rest.
  let largestGap = 0;
  let families = 0;
  for (let k = 0; k < significant.length; k++) {
    const here = significant[k]!;
    const next = significant[(k + 1) % significant.length]!;
    const gapBins =
      (next - here + HUE_BINS) % HUE_BINS || (significant.length === 1 ? HUE_BINS : 0);
    largestGap = Math.max(largestGap, gapBins);
    // Two or more empty bins (20 degrees) between two significant bins start a new family.
    if (gapBins > 2) families += 1;
  }
  const spanDeg = (HUE_BINS - largestGap + 1) * step;
  return {
    colouredShare,
    families: Math.max(1, families),
    spanDeg,
    monochrome: spanDeg <= COLOUR_MONOCHROME_SPAN_DEG,
    hues: significant.map((i) => i * step + step / 2),
  };
}

export interface Coverage {
  /** The bounding box of the content as a share of the image. */
  share: number;
  box: { x: number; y: number; width: number; height: number } | null;
  /** The colour taken as empty: the most common colour of the outermost pixel ring. */
  background: [number, number, number];
}

/**
 * How much of the viewport the piece covers: the bounding box of pixels that differ from the background, where
 * the background is the most common colour of the image's border. A fixed 800x600 canvas in a 1080x1920 window
 * covers 23 %; a canvas that fills the window covers it all as soon as its content reaches the edges. Rows and
 * columns with fewer than a few content pixels are ignored, so one stray pixel does not stretch the box.
 */
export function coverage(img: RgbImage): Coverage {
  const { width, height, data } = img;
  const counts = new Map<number, number>();
  const key = (i: number) =>
    ((data[i]! >> 4) << 8) | ((data[i + 1]! >> 4) << 4) | (data[i + 2]! >> 4);
  const tally = (x: number, y: number) => {
    const k = key((y * width + x) * 3);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  };
  for (let x = 0; x < width; x++) {
    tally(x, 0);
    tally(x, height - 1);
  }
  for (let y = 1; y < height - 1; y++) {
    tally(0, y);
    tally(width - 1, y);
  }
  let bestKey = 0;
  let best = -1;
  for (const [k, n] of counts) {
    if (n > best) {
      best = n;
      bestKey = k;
    }
  }
  // The average of the border pixels in the winning bucket, not the bucket's corner.
  const sum = [0, 0, 0];
  let n = 0;
  const addIf = (x: number, y: number) => {
    const i = (y * width + x) * 3;
    if (key(i) !== bestKey) return;
    sum[0]! += data[i]!;
    sum[1]! += data[i + 1]!;
    sum[2]! += data[i + 2]!;
    n += 1;
  };
  for (let x = 0; x < width; x++) {
    addIf(x, 0);
    addIf(x, height - 1);
  }
  for (let y = 1; y < height - 1; y++) {
    addIf(0, y);
    addIf(width - 1, y);
  }
  const bg: [number, number, number] = [
    Math.round(sum[0]! / n),
    Math.round(sum[1]! / n),
    Math.round(sum[2]! / n),
  ];

  const rowCounts = new Uint32Array(height);
  const colCounts = new Uint32Array(width);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      if (
        Math.abs(data[i]! - bg[0]) > PIXEL_DIFF_THRESHOLD ||
        Math.abs(data[i + 1]! - bg[1]) > PIXEL_DIFF_THRESHOLD ||
        Math.abs(data[i + 2]! - bg[2]) > PIXEL_DIFF_THRESHOLD
      ) {
        rowCounts[y]! += 1;
        colCounts[x]! += 1;
      }
    }
  }
  const minRow = Math.max(2, Math.ceil(width * 0.002));
  const minCol = Math.max(2, Math.ceil(height * 0.002));
  const first = (arr: Uint32Array, min: number) => arr.findIndex((v) => v >= min);
  const last = (arr: Uint32Array, min: number) => {
    for (let i = arr.length - 1; i >= 0; i--) if (arr[i]! >= min) return i;
    return -1;
  };
  const y0 = first(rowCounts, minRow);
  const x0 = first(colCounts, minCol);
  if (y0 < 0 || x0 < 0) return { share: 0, box: null, background: bg };
  const y1 = last(rowCounts, minRow);
  const x1 = last(colCounts, minCol);
  const box = { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
  return { share: (box.width * box.height) / (width * height), box, background: bg };
}
