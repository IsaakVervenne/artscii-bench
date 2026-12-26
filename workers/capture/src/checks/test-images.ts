// Synthetic images for the check tests: RGB images drawn in code and an 8-bit PNG encoder that uses every row
// filter, so the decoder in pixels.ts is tested against each of them. Not used outside tests.
import { deflateSync } from 'node:zlib';
import type { RgbImage } from './pixels.ts';

export function solid(width: number, height: number, rgb: [number, number, number]): RgbImage {
  const data = new Uint8Array(width * height * 3);
  for (let i = 0; i < data.length; i += 3) data.set(rgb, i);
  return { width, height, data };
}

/** Paints a rectangle onto `img` in place and returns it. */
export function rect(
  img: RgbImage,
  x: number,
  y: number,
  w: number,
  h: number,
  rgb: [number, number, number],
): RgbImage {
  for (let yy = y; yy < Math.min(img.height, y + h); yy++) {
    for (let xx = x; xx < Math.min(img.width, x + w); xx++)
      img.data.set(rgb, (yy * img.width + xx) * 3);
  }
  return img;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function chunk(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, 'latin1');
  // The decoder does not check CRCs; a zero keeps the encoder short.
  return Buffer.concat([head, body, Buffer.alloc(4)]);
}

/** Encodes an RGB image as an 8-bit PNG (colour type 2, or 6 with `alpha`), cycling through the five filters. */
export function encodePng(img: RgbImage, alpha = false): Buffer {
  const channels = alpha ? 4 : 3;
  const stride = img.width * channels;
  const pixels = new Uint8Array(img.height * stride);
  for (let p = 0; p < img.width * img.height; p++) {
    pixels.set(img.data.subarray(p * 3, p * 3 + 3), p * channels);
    if (alpha) pixels[p * channels + 3] = 255;
  }
  const raw = Buffer.alloc(img.height * (stride + 1));
  for (let y = 0; y < img.height; y++) {
    const filter = y % 5;
    raw[y * (stride + 1)] = filter;
    for (let x = 0; x < stride; x++) {
      const v = pixels[y * stride + x]!;
      const a = x >= channels ? pixels[y * stride + x - channels]! : 0;
      const b = y > 0 ? pixels[(y - 1) * stride + x]! : 0;
      const c = x >= channels && y > 0 ? pixels[(y - 1) * stride + x - channels]! : 0;
      const predicted = [0, a, b, (a + b) >> 1, paeth(a, b, c)][filter]!;
      raw[y * (stride + 1) + 1 + x] = (v - predicted) & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(img.width, 0);
  ihdr.writeUInt32BE(img.height, 4);
  ihdr[8] = 8;
  ihdr[9] = alpha ? 6 : 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
