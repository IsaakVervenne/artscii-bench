// The server checks an uploaded capture is a PNG and reads its size from the header, instead of trusting the
// worker's word for either. No decoder: the signature and the IHDR chunk are enough for both.
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface PngSize {
  width: number;
  height: number;
}

/** Width and height of a PNG, or null when `data` does not start like one. */
export function pngSize(data: Buffer): PngSize | null {
  // Signature (8), then the first chunk: length (4), type "IHDR" (4), width (4), height (4).
  if (data.length < 24 || !data.subarray(0, 8).equals(SIGNATURE)) return null;
  if (data.toString('latin1', 12, 16) !== 'IHDR') return null;
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  if (width === 0 || height === 0) return null;
  return { width, height };
}
