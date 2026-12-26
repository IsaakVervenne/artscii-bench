import { readFileSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { decodePng } from '../checks/pixels.ts';
import { pathPoint } from './pointer.ts';
import { renderScene, samplePath, SAMPLES, samplesFor, SAMPLES_DIR } from './samples.ts';

describe('samples', () => {
  it('are small files inside assets/samples/', () => {
    for (const kind of ['image', 'video'] as const) {
      // A file system path for DOM.setFileInputFiles, so backslashes on Windows.
      const path = samplePath(kind);
      expect(path.endsWith(join(sep, 'assets', 'samples', SAMPLES[kind].file))).toBe(true);
      expect(statSync(path).size).toBeLessThan(300 * 1024);
    }
    expect(SAMPLES_DIR.pathname.endsWith('/assets/samples/')).toBe(true);
  });

  it('hold the scene: the PNG pixel for pixel, the video as a WebM', () => {
    const png = decodePng(readFileSync(samplePath('image')));
    const scene = renderScene(SAMPLES.image.width, SAMPLES.image.height, 0);
    expect({ width: png.width, height: png.height }).toEqual({ width: 640, height: 360 });
    expect(Buffer.from(png.data).equals(Buffer.from(scene.data))).toBe(true);
    // The EBML magic; the generator played it back before writing it (scripts/make-samples.ts).
    expect(readFileSync(samplePath('video')).subarray(0, 4)).toEqual(
      Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
    );
  });

  it("pick the sample from the input's accept attribute", () => {
    expect(samplesFor('image/*')).toEqual(['image']);
    expect(samplesFor('.PNG, .jpg')).toEqual(['image']);
    expect(samplesFor('video/*')).toEqual(['video']);
    expect(samplesFor('video/mp4,.webm')).toEqual(['video']);
    expect(samplesFor('image/*,video/*')).toEqual(['image', 'video']);
    expect(samplesFor(null)).toEqual(['image', 'video']);
    expect(samplesFor('')).toEqual(['image', 'video']);
    expect(samplesFor('audio/*')).toEqual(['image', 'video']);
  });
});

describe('pointer path', () => {
  it('stays in the middle of the viewport and is the same every run', () => {
    const viewport = { width: 1280, height: 720 };
    for (let segment = 0; segment < 6; segment++) {
      for (let i = 0; i < 50; i++) {
        const p = pathPoint(viewport, segment, i, 50);
        expect(p.x).toBeGreaterThanOrEqual(0.1 * 1280);
        expect(p.x).toBeLessThanOrEqual(0.9 * 1280);
        expect(p.y).toBeGreaterThanOrEqual(0.1 * 720);
        expect(p.y).toBeLessThanOrEqual(0.9 * 720);
      }
    }
    expect(pathPoint(viewport, 2, 7, 30)).toEqual(pathPoint(viewport, 2, 7, 30));
    // Segments end in different places, so each click lands somewhere new.
    const ends = [0, 1, 2, 3].map((s) => pathPoint(viewport, s, 29, 30));
    expect(new Set(ends.map((p) => `${p.x},${p.y}`)).size).toBe(4);
  });
});
