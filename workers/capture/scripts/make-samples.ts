// Makes the two media samples in assets/samples/ from the scene in src/input/samples.ts: a 640x360 PNG of the
// scene at t = 0 and a 4 s, 320x180 WebM of it moving. The frames are computed here; Chromium (Playwright's
// headless shell, no ffmpeg needed) only encodes them: the PNG through a canvas, the video with MediaRecorder in
// real time. MediaRecorder writes a WebM without a duration, so this script adds one, then plays the file back
// and checks that it looks like the scene.
//
//   node workers/capture/scripts/make-samples.ts [out-dir]     # default: assets/samples/
//
// The bytes differ from run to run (the encoder runs in real time); the pictures do not. Run it on a machine with
// Playwright's Chromium.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { lumaGrid, pearson } from '../src/checks/media-input/correlate.ts';
import { decodePng } from '../src/checks/pixels.ts';
import { renderScene, SAMPLES, SAMPLES_DIR } from '../src/input/samples.ts';

const outDir = process.argv[2] ?? fileURLToPath(SAMPLES_DIR);
mkdirSync(outDir, { recursive: true });

/** RGBA bytes of the scene, base64, for putImageData in the page. */
function rgba(width: number, height: number, t: number): string {
  const rgb = renderScene(width, height, t).data;
  const out = Buffer.alloc(width * height * 4);
  for (let p = 0; p < width * height; p++) {
    out[p * 4] = rgb[p * 3]!;
    out[p * 4 + 1] = rgb[p * 3 + 1]!;
    out[p * 4 + 2] = rgb[p * 3 + 2]!;
    out[p * 4 + 3] = 255;
  }
  return out.toString('base64');
}

// Page code, as text: this workspace has no DOM types, and nothing here runs model output.
const PAGE_HELPERS = `
const fromB64 = (s) => Uint8ClampedArray.from(atob(s), (c) => c.charCodeAt(0));
const toB64 = async (blob) => {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const canvasOf = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
`;

const PNG_PAGE = `async ({ width, height, frame }) => {
  ${PAGE_HELPERS}
  const c = canvasOf(width, height);
  c.getContext('2d').putImageData(new ImageData(fromB64(frame), width, height), 0, 0);
  return toB64(await new Promise((resolve) => c.toBlob(resolve, 'image/png')));
}`;

const VIDEO_PAGE = `async ({ width, height, fps, frames }) => {
  ${PAGE_HELPERS}
  const c = canvasOf(width, height);
  const ctx = c.getContext('2d');
  const images = frames.map((f) => new ImageData(fromB64(f), width, height));
  const mimeType = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8'].find((t) => MediaRecorder.isTypeSupported(t));
  if (!mimeType) throw new Error('this Chromium cannot record WebM');
  ctx.putImageData(images[0], 0, 0);
  const stream = c.captureStream(0);
  const track = stream.getVideoTracks()[0];
  const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 300000 });
  const chunks = [];
  recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  const stopped = new Promise((resolve) => { recorder.onstop = resolve; });
  recorder.start();
  const start = performance.now();
  for (let i = 0; i < images.length; i++) {
    const due = start + (i * 1000) / fps;
    while (performance.now() < due) await new Promise((r) => setTimeout(r, Math.max(1, due - performance.now())));
    ctx.putImageData(images[i], 0, 0);
    track.requestFrame();
  }
  const end = start + (images.length * 1000) / fps;
  while (performance.now() < end) await new Promise((r) => setTimeout(r, Math.max(1, end - performance.now())));
  recorder.stop();
  await stopped;
  return { mimeType, durationMs: performance.now() - start, webm: await toB64(new Blob(chunks)) };
}`;

/** Plays the WebM back and returns its duration, size and the frame at `atS` as RGBA. */
const PLAYBACK_PAGE = `async ({ webm, atS }) => {
  ${PAGE_HELPERS}
  const v = document.createElement('video');
  v.muted = true;
  v.src = URL.createObjectURL(new Blob([fromB64(webm)], { type: 'video/webm' }));
  await new Promise((resolve, reject) => { v.onloadeddata = resolve; v.onerror = () => reject(new Error('the WebM does not play')); });
  v.currentTime = atS;
  await new Promise((resolve) => { v.onseeked = resolve; });
  const c = canvasOf(v.videoWidth, v.videoHeight);
  const ctx = c.getContext('2d');
  ctx.drawImage(v, 0, 0);
  const data = ctx.getImageData(0, 0, c.width, c.height).data;
  let s = '';
  for (let i = 0; i < data.length; i += 0x8000) s += String.fromCharCode(...data.subarray(i, i + 0x8000));
  return { duration: v.duration, width: v.videoWidth, height: v.videoHeight, frame: btoa(s) };
}`;

// ---- WebM duration ----

const ID_SEGMENT = 0x18538067;
const ID_INFO = 0x1549a966;
const ID_TIMECODE_SCALE = 0x2ad7b1;
const ID_DURATION = 0x4489;

/** Length of the EBML variable-length integer starting with `first`. */
function vintLength(first: number): number {
  for (let n = 1; n <= 8; n++) if (first & (0x80 >> (n - 1))) return n;
  throw new Error('not an EBML variable-length integer');
}

function readId(buf: Buffer, at: number): { id: number; next: number } {
  const n = vintLength(buf[at]!);
  return { id: buf.readUIntBE(at, n), next: at + n };
}

function readSize(buf: Buffer, at: number): { size: number; length: number; next: number } {
  const n = vintLength(buf[at]!);
  let size = buf[at]! & (0xff >> n);
  for (let i = 1; i < n; i++) size = size * 256 + buf[at + i]!;
  return { size, length: n, next: at + n };
}

function writeSize(size: number, length: number): Buffer {
  if (size >= 2 ** (7 * length) - 1)
    throw new Error('the new Info size does not fit its old length');
  const out = Buffer.alloc(length);
  let rest = size;
  for (let i = length - 1; i >= 0; i--) {
    out[i] = rest % 256;
    rest = Math.floor(rest / 256);
  }
  out[0]! |= 0x80 >> (length - 1);
  return out;
}

/** Adds a Duration element to the Segment's Info, which MediaRecorder leaves out. */
function withDuration(webm: Buffer, durationMs: number): Buffer {
  let at = 0;
  // The EBML header.
  const header = readId(webm, at);
  const headerSize = readSize(webm, header.next);
  at = headerSize.next + headerSize.size;
  const segment = readId(webm, at);
  if (segment.id !== ID_SEGMENT) throw new Error('no Segment after the EBML header');
  at = readSize(webm, segment.next).next;
  for (;;) {
    const el = readId(webm, at);
    const size = readSize(webm, el.next);
    if (el.id !== ID_INFO) {
      at = size.next + size.size;
      if (at >= webm.length) throw new Error('no Info element in the Segment');
      continue;
    }
    let scale = 1_000_000;
    for (let p = size.next; p < size.next + size.size;) {
      const child = readId(webm, p);
      const childSize = readSize(webm, child.next);
      if (child.id === ID_DURATION) return webm;
      if (child.id === ID_TIMECODE_SCALE) scale = webm.readUIntBE(childSize.next, childSize.size);
      p = childSize.next + childSize.size;
    }
    const duration = Buffer.alloc(11);
    duration.writeUInt16BE(ID_DURATION, 0);
    duration[2] = 0x88;
    duration.writeDoubleBE((durationMs * 1_000_000) / scale, 3);
    const end = size.next + size.size;
    return Buffer.concat([
      webm.subarray(0, el.next),
      writeSize(size.size + duration.length, size.length),
      webm.subarray(size.next, end),
      duration,
      webm.subarray(end),
    ]);
  }
}

// ---- Main ----

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  await page.setContent('<!DOCTYPE html><title>samples</title>');

  const image = SAMPLES.image;
  const png = Buffer.from(
    await page.evaluate<string>(
      `(${PNG_PAGE})(${JSON.stringify({ width: image.width, height: image.height, frame: rgba(image.width, image.height, 0) })})`,
    ),
    'base64',
  );
  const decoded = decodePng(png);
  const expected = renderScene(image.width, image.height, 0);
  if (!Buffer.from(decoded.data).equals(Buffer.from(expected.data))) {
    throw new Error('the PNG does not hold the scene pixel for pixel');
  }
  writeFileSync(join(outDir, image.file), png);
  console.log(`${image.file}: ${png.length} bytes`);

  const video = SAMPLES.video;
  const frames = Array.from({ length: video.durationS * video.fps }, (_, i) =>
    rgba(video.width, video.height, i / video.fps),
  );
  const recorded = await page.evaluate<{ mimeType: string; durationMs: number; webm: string }>(
    `(${VIDEO_PAGE})(${JSON.stringify({ width: video.width, height: video.height, fps: video.fps, frames })})`,
  );
  const webm = withDuration(Buffer.from(recorded.webm, 'base64'), video.durationS * 1000);

  // Play it back: a finite duration, the right size, and the frame at 2 s must look like the scene at 2 s.
  const atS = 2;
  const played = await page.evaluate<{
    duration: number;
    width: number;
    height: number;
    frame: string;
  }>(`(${PLAYBACK_PAGE})(${JSON.stringify({ webm: webm.toString('base64'), atS })})`);
  if (!Number.isFinite(played.duration) || Math.abs(played.duration - video.durationS) > 0.5) {
    throw new Error(`the WebM's duration is ${played.duration} s, not ${video.durationS} s`);
  }
  if (played.width !== video.width || played.height !== video.height) {
    throw new Error(`the WebM is ${played.width}x${played.height}`);
  }
  const rgbaFrame = Buffer.from(played.frame, 'base64');
  const rgb = new Uint8Array(played.width * played.height * 3);
  for (let p = 0; p < played.width * played.height; p++) {
    rgb.set(rgbaFrame.subarray(p * 4, p * 4 + 3), p * 3);
  }
  const frame = { width: played.width, height: played.height, data: rgb };
  const r = pearson(
    lumaGrid(frame, 32, 18),
    lumaGrid(renderScene(video.width, video.height, atS), 32, 18),
  );
  if (r === null || r < 0.95) throw new Error(`the WebM's frame at ${atS} s correlates ${r}`);
  writeFileSync(join(outDir, video.file), webm);
  console.log(
    `${video.file}: ${webm.length} bytes, ${recorded.mimeType}, recorded in ${Math.round(recorded.durationMs)} ms, ` +
      `plays ${played.duration} s, frame at ${atS} s correlates ${r.toFixed(3)}`,
  );
} finally {
  await browser.close();
}
