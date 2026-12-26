import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_LIST_FRAMES,
  assertClipBounded,
  clipCommands,
  clipFrameCount,
  concatList,
} from './encode.ts';
import { FFMPEG_LIMITS, findFfmpeg, runFfmpeg } from './ffmpeg.ts';
import { sweepExportDirs } from './index.ts';

describe('concatList', () => {
  it('keeps each frame until the next one and the last until the end, listing the last file twice', () => {
    const list = concatList(
      [
        { name: 'f000001.jpg', atMs: 40 },
        { name: 'f000000.jpg', atMs: 0 },
        { name: 'f000002.jpg', atMs: 1000 },
      ],
      1500,
    );
    expect(list).toBe(
      [
        'ffconcat version 1.0',
        'file f000000.jpg',
        'duration 0.040000',
        'file f000001.jpg',
        'duration 0.960000',
        'file f000002.jpg',
        'duration 0.500000',
        'file f000002.jpg',
        '',
      ].join('\n'),
    );
  });

  it('refuses an empty recording', () => {
    expect(() => concatList([], 1000)).toThrow(/at least one frame/);
  });
});

describe('concatList bounds', () => {
  it('never spans more than the clip, whatever timestamps the screencast sent', () => {
    // One frame that claims to last an hour, one before the start, one past the end, one NaN.
    const list = concatList(
      [
        { name: 'f000000.jpg', atMs: 0 },
        { name: 'f000001.jpg', atMs: -50 },
        { name: 'f000002.jpg', atMs: 3_600_000 },
        { name: 'f000003.jpg', atMs: Number.NaN },
      ],
      2000,
    );
    expect(list).toBe(
      [
        'ffconcat version 1.0',
        'file f000000.jpg',
        'duration 2.000000',
        'file f000000.jpg',
        '',
      ].join('\n'),
    );
    const total = [...list.matchAll(/^duration (\S+)$/gm)].reduce((s, m) => s + Number(m[1]), 0);
    expect(total).toBeLessThanOrEqual(2);
  });

  it('refuses a recording with far more frames than a screencast gives', () => {
    const frames = Array.from({ length: MAX_LIST_FRAMES + 1 }, (_, i) => ({
      name: `f${i}.jpg`,
      atMs: i / 1000,
    }));
    expect(() => concatList(frames, 30_000)).toThrow(/more than/);
  });
});

describe('clip frame cap', () => {
  it('allows the longest plan and refuses anything past MAX_CLIP_FRAMES', () => {
    expect(assertClipBounded('tiktok', 30_000, true)).toBe(960);
    expect(clipFrameCount('gif', 30_000, true)).toBe(480);
    expect(() => assertClipBounded('tiktok', 3_600_000, false)).toThrow(/at most 1000/);
    expect(() =>
      clipCommands('mp4', { list: 'l', durationMs: 3_600_000, titleCard: null, out: 'o.mp4' }),
    ).toThrow(/at most 1000/);
  });
});

describe('clipCommands', () => {
  const graph = (args: string[]) => args[args.indexOf('-filter_complex') + 1]!;
  const inputs = { list: 'frames.txt', durationMs: 3000, titleCard: null, out: 'out.mp4' };

  it('fits the 9:16 export into 1080x1920 at 30 fps as H.264 with faststart, bounded in and out', () => {
    const commands = clipCommands('tiktok', inputs);
    expect(commands).toHaveLength(1);
    const args = commands[0]!;
    expect(graph(args)).toContain('fps=30,scale=1080:1920:force_original_aspect_ratio=decrease');
    expect(graph(args)).toContain('pad=1080:1920');
    expect(args).toEqual(
      expect.arrayContaining([
        '-threads',
        '4',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-r',
        '30',
      ]),
    );
    expect(args.join(' ')).toContain('-movflags +faststart');
    // The concat input is cut at the clip's length, and the output stops at its frame count.
    expect(args.slice(0, 6)).toEqual(['-f', 'concat', '-t', '3.000', '-i', 'frames.txt']);
    expect(args.join(' ')).toContain('-frames:v 90');
    expect(args.at(-1)).toBe('out.mp4');
  });

  it('puts the title card first for two seconds and joins it to the piece', () => {
    const [args] = clipCommands('mp4', { ...inputs, titleCard: 'title.png' });
    expect(args!.slice(0, 8)).toEqual([
      '-loop',
      '1',
      '-framerate',
      '30',
      '-t',
      '2.000',
      '-i',
      'title.png',
    ]);
    expect(args!.slice(8, 14)).toEqual(['-f', 'concat', '-t', '3.000', '-i', 'frames.txt']);
    expect(graph(args!)).toContain('[card][piece]concat=n=2:v=1:a=0[v]');
    expect(args!.join(' ')).toContain('-frames:v 150');
  });

  it('makes a looping GIF at 640x360 and 15 fps in two passes, never palettegen and paletteuse in one', () => {
    const commands = clipCommands('gif', { ...inputs, titleCard: 'title.png', out: 'out.gif' });
    expect(commands).toHaveLength(2);
    const [palette, clip] = commands as [string[], string[]];
    expect(graph(palette)).toContain('fps=15,scale=640:360');
    expect(graph(palette)).toContain('palettegen=stats_mode=diff');
    expect(graph(palette)).not.toContain('paletteuse');
    expect(palette.slice(-3)).toEqual(['-frames:v', '1', 'palette-gif.png']);
    expect(graph(clip)).not.toContain('palettegen');
    expect(graph(clip)).not.toContain('split');
    // Inputs: title card, concat list, palette; paletteuse reads the third.
    expect(clip.join(' ')).toContain('-i palette-gif.png');
    expect(graph(clip)).toContain('[v][2:v]paletteuse');
    expect(clip).toEqual(expect.arrayContaining(['-loop', '0', '-frames:v', '75']));
    expect(clip).not.toContain('libx264');
  });
});

describe('findFfmpeg', () => {
  it('refuses an ARTSCII_FFMPEG that does not run, instead of falling back quietly', () => {
    expect(() => findFfmpeg({ ARTSCII_FFMPEG: '/nowhere/ffmpeg' })).toThrow(/ARTSCII_FFMPEG/);
  });

  it('finds the binary @ffmpeg-installer ships', () => {
    expect(findFfmpeg({})?.source).toBe('@ffmpeg-installer');
  });
});

// The 2026-12-02 runaway, on purpose and under tight caps: an endless source into a one-pass palettegen graph,
// with `-t` as an output option, buffers every frame. The watchdog must stop it at the RSS cap within seconds.
describe.runIf(process.platform === 'linux')('runFfmpeg limits', () => {
  it('kills an ffmpeg that grows past its memory cap', async () => {
    const ffmpeg = findFfmpeg({});
    if (!ffmpeg) throw new Error('ffmpeg not found; run npm ci');
    const dir = mkdtempSync(path.join(os.tmpdir(), 'artscii-ffmpeg-cap-'));
    const started = Date.now();
    try {
      await expect(
        runFfmpeg(
          ffmpeg.path,
          [
            '-f',
            'lavfi',
            '-i',
            'life=s=80x45:r=15,scale=640:360',
            '-filter_complex',
            '[0:v]split[a][b];[a]palettegen[p];[b][p]paletteuse[out]',
            '-map',
            '[out]',
            '-t',
            '2',
            'out.gif',
          ],
          {
            cwd: dir,
            signal: new AbortController().signal,
            limits: {
              rssBytes: 256 * 1024 ** 2,
              addressSpaceBytes: 1024 ** 3,
              timeoutMs: 20_000,
            },
          },
        ),
      ).rejects.toThrow(/more than 256 MiB|alloc/i);
      // Stopped by a memory limit, well before the wall-clock timeout.
      expect(Date.now() - started).toBeLessThan(15_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('stops an ffmpeg at its own timeout', async () => {
    const ffmpeg = findFfmpeg({});
    if (!ffmpeg) throw new Error('ffmpeg not found; run npm ci');
    const dir = mkdtempSync(path.join(os.tmpdir(), 'artscii-ffmpeg-cap-'));
    try {
      // An endless source into a null sink: tiny memory, never ends.
      await expect(
        runFfmpeg(ffmpeg.path, ['-re', '-f', 'lavfi', '-i', 'color=s=16x16', '-f', 'null', '-'], {
          cwd: dir,
          signal: new AbortController().signal,
          limits: { ...FFMPEG_LIMITS, timeoutMs: 1500 },
        }),
      ).rejects.toThrow(/longer than 2 s/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

// A stand-in for ffmpeg that writes the environment it got, run through runFfmpeg's own shell and ulimit.
// Linux only: the stand-in is a shell script, and on Windows runFfmpeg spawns ffmpeg without a shell, so only a
// real .exe would start. harness/browser.test.ts and child-env.test.ts cover the Windows side of the list.
describe.runIf(process.platform === 'linux')('runFfmpeg environment', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('starts ffmpeg without the capture token', async () => {
    vi.stubEnv('ARTSCII_CAPTURE_TOKEN', 'capture-secret');
    vi.stubEnv('LANG', 'en_US.UTF-8');
    const dir = mkdtempSync(path.join(os.tmpdir(), 'artscii-ffmpeg-env-'));
    try {
      const fake = path.join(dir, 'fake-ffmpeg');
      writeFileSync(fake, '#!/bin/sh\nenv > env.txt\n');
      chmodSync(fake, 0o755);
      await runFfmpeg(fake, [], {
        cwd: dir,
        signal: new AbortController().signal,
        limits: { ...FFMPEG_LIMITS, timeoutMs: 10_000 },
      });
      const seen = readFileSync(path.join(dir, 'env.txt'), 'utf8');
      expect(seen).not.toContain('ARTSCII_');
      expect(seen).not.toContain('capture-secret');
      expect(seen).toMatch(/^LANG=en_US\.UTF-8$/m);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('sweepExportDirs', () => {
  it('removes folders of dead workers and of this process, keeps live workers and anything else', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'artscii-sweep-test-'));
    try {
      for (const name of [
        'artscii-export-111-aaaa',
        'artscii-export-222-bbbb',
        `artscii-export-${process.pid}-cccc`,
        'other-folder',
      ]) {
        mkdirSync(path.join(root, name, 'landscape'), { recursive: true });
      }
      const removed = await sweepExportDirs(root, (pid) => pid === 222);
      expect(removed).toBe(2);
      expect(readdirSync(root).sort()).toEqual(['artscii-export-222-bbbb', 'other-folder']);
      expect(await sweepExportDirs(path.join(root, 'missing'))).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
