// The media samples the worker feeds a media-tier piece: one image and one short video, both
// drawn from the scene below by workers/capture/scripts/make-samples.ts and committed under assets/samples/. The
// same scene, evaluated here, is the reference `media-input` correlates the piece's frames with, so the check needs
// no video decoder. The worker only ever hands the browser a path from this list.
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { RgbImage } from '../checks/pixels.ts';

export type SampleKind = 'image' | 'video';

export interface Sample {
  kind: SampleKind;
  /** File name in assets/samples/. */
  file: string;
  mime: string;
  width: number;
  height: number;
  /** 0 for the image. */
  durationS: number;
  /** Frames per second of the video; 0 for the image. */
  fps: number;
}

export const SAMPLES: Readonly<Record<SampleKind, Sample>> = {
  image: {
    kind: 'image',
    file: 'scene-still.png',
    mime: 'image/png',
    width: 640,
    height: 360,
    durationS: 0,
    fps: 0,
  },
  video: {
    kind: 'video',
    file: 'scene-clip.webm',
    mime: 'video/webm',
    width: 320,
    height: 180,
    durationS: 4,
    fps: 15,
  },
};

/** The repository's assets/samples/, from workers/capture/src/input/. */
export const SAMPLES_DIR = new URL('../../../../assets/samples/', import.meta.url);

/**
 * The absolute path of a sample, for `DOM.setFileInputFiles`. It must resolve (links included) to a file inside
 * assets/samples/: the browser reads whatever path it gets, and a piece receives the file's bytes.
 */
export function samplePath(kind: SampleKind): string {
  const dir = realpathSync(fileURLToPath(SAMPLES_DIR));
  const file = fileURLToPath(new URL(SAMPLES[kind].file, SAMPLES_DIR));
  if (!existsSync(file)) {
    throw new Error(
      `The ${kind} sample ${SAMPLES[kind].file} is missing from assets/samples/; restore it from git.`,
    );
  }
  const real = realpathSync(file);
  if (!real.startsWith(`${dir}/`) && !real.startsWith(`${dir}\\`)) {
    throw new Error(`The ${kind} sample resolves outside assets/samples/.`);
  }
  return real;
}

const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.avif', '.svg'];
const VIDEO_EXTENSIONS = ['.webm', '.mp4', '.m4v', '.mov', '.ogv', '.mkv'];

/**
 * Which samples to try, in order, for a file input's `accept` attribute. One that names only images or only video
 * gets that sample; one that names both, neither or nothing gets the image first and the video when the image
 * did not show (the media prompts ask for a file input, not a particular `accept`).
 */
export function samplesFor(accept: string | null): SampleKind[] {
  const tokens = (accept ?? '')
    .toLowerCase()
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  const image = tokens.some((t) => t.startsWith('image/') || IMAGE_EXTENSIONS.includes(t));
  const video = tokens.some((t) => t.startsWith('video/') || VIDEO_EXTENSIONS.includes(t));
  if (image && !video) return ['image'];
  if (video && !image) return ['video'];
  return ['image', 'video'];
}

// ---- The scene ----
//
// A dark field with a warm disc in the upper left, a white post and a cyan bar in the lower right: low-frequency
// and lopsided, so a 32-cell luminance grid of an ASCII rendering still matches it, while a centred piece that
// ignores the file does not. In the video the disc swings to the right and back once every 4 s.

const BACKGROUND: [number, number, number] = [12, 14, 28];
const DISC: [number, number, number] = [255, 190, 60];
const POST: [number, number, number] = [235, 235, 235];
const BAR: [number, number, number] = [70, 210, 255];
/** Disc radius as a share of the frame height. */
const DISC_RADIUS = 0.2;
const ASPECT = 16 / 9;

/** The disc's centre (u, v in 0-1 of the frame) at `t` seconds; a still sample is t = 0. */
export function discCentre(t: number): [number, number] {
  const period = SAMPLES.video.durationS;
  return [0.27 + 0.33 * (0.5 - 0.5 * Math.cos((2 * Math.PI * t) / period)), 0.36];
}

/** The scene's colour at (u, v), both 0-1 across the 16:9 frame, at `t` seconds. */
export function sceneRgb(u: number, v: number, t: number): [number, number, number] {
  const [cu, cv] = discCentre(t);
  // Distances in frame heights, so the disc is round in a 16:9 frame.
  const dx = (u - cu) * ASPECT;
  const dy = v - cv;
  if (dx * dx + dy * dy <= DISC_RADIUS * DISC_RADIUS) return DISC;
  if (u >= 0.8 && u <= 0.87 && v >= 0.12 && v < 0.7) return POST;
  if (u >= 0.55 && u <= 0.94 && v >= 0.7 && v <= 0.83) return BAR;
  return BACKGROUND;
}

/** The scene drawn at `width` x `height`, one sample per pixel centre. */
export function renderScene(width: number, height: number, t: number): RgbImage {
  const data = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      data.set(sceneRgb((x + 0.5) / width, (y + 0.5) / height, t), (y * width + x) * 3);
    }
  }
  return { width, height, data };
}

/** The aspect ratio (width / height) of both samples. */
export const SCENE_ASPECT = ASPECT;

/**
 * The scene times a piece's frame is compared with: the still is t = 0; a playing video can show any moment, so
 * every quarter second of it.
 */
export function sampleCorrelationTimes(kind: SampleKind): number[] {
  if (kind === 'image') return [0];
  const steps = SAMPLES.video.durationS * 4;
  return Array.from({ length: steps }, (_, i) => i / 4);
}
