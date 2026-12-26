// The ffmpeg side of a clip: a concat list that keeps each recorded frame on screen as long as it was, and the
// commands per clip kind. Every clip is resampled to a constant frame rate and fitted into its fixed size with
// black bars, so a piece that ignores the viewport still gives a file of the planned size.
//
// Every command is bounded three times over (ADR 0017): the concat list never spans more than the clip, the concat
// input is cut at the clip's length (`-t` before `-i`), and the output stops at the clip's frame count
// (`-frames:v`). A GIF is made in two passes, because a one-pass `split → palettegen → paletteuse` graph holds
// every frame in memory until palettegen sees the end of its input; with an endless input that never comes, and
// on 2026-12-02 one such ffmpeg grew to 17.4 GiB and took its host down.
import { CLIP_SPECS, TITLE_CARD_MS, type ClipKind } from '@artscii/shared/exports';
import type { RecordedFrame } from './record.ts';

/** The shortest time a frame is listed for; ffmpeg's concat demuxer rounds to microseconds anyway. */
const MIN_FRAME_S = 0.001;

/** More list entries than a 30 s screencast at 60 fps gives; a longer list means the recording went wrong. */
export const MAX_LIST_FRAMES = 10_000;

/**
 * The most frames any clip may have: 32 s (the longest recording plus the title card) at 30 fps is 960. A plan
 * past it is refused before ffmpeg starts.
 */
export const MAX_CLIP_FRAMES = 1000;

/**
 * An ffconcat list of the recorded frames: each lasts until the next one, the last until the clip's end. Frames
 * outside `[0, durationMs)` are dropped, so the list never spans more than the clip, whatever timestamps Chromium
 * sent. The last file is listed twice, because the demuxer ignores the duration of the final entry otherwise.
 */
export function concatList(frames: readonly RecordedFrame[], durationMs: number): string {
  if (!(durationMs > 0)) throw new Error('A clip needs a positive length.');
  const sorted = frames
    .filter((f) => Number.isFinite(f.atMs) && f.atMs >= 0 && f.atMs < durationMs)
    .sort((a, b) => a.atMs - b.atMs);
  if (sorted.length === 0) throw new Error('A clip needs at least one frame.');
  if (sorted.length > MAX_LIST_FRAMES) {
    throw new Error(`A recording of ${sorted.length} frames is more than ${MAX_LIST_FRAMES}.`);
  }
  const lines = ['ffconcat version 1.0'];
  sorted.forEach((frame, i) => {
    const next = Math.min(sorted[i + 1]?.atMs ?? durationMs, durationMs);
    const seconds = Math.max(MIN_FRAME_S, (next - frame.atMs) / 1000);
    lines.push(`file ${frame.name}`, `duration ${seconds.toFixed(6)}`);
  });
  lines.push(`file ${sorted.at(-1)!.name}`);
  return `${lines.join('\n')}\n`;
}

/** How many frames a clip of this kind has: the piece plus the title card, at the clip's rate. */
export function clipFrameCount(kind: ClipKind, durationMs: number, titleCard: boolean): number {
  const totalMs = durationMs + (titleCard ? TITLE_CARD_MS : 0);
  return Math.ceil((totalMs / 1000) * CLIP_SPECS[kind].fps);
}

/** Refuses a clip longer than MAX_CLIP_FRAMES, before any ffmpeg runs. */
export function assertClipBounded(kind: ClipKind, durationMs: number, titleCard: boolean): number {
  const frames = clipFrameCount(kind, durationMs, titleCard);
  if (!Number.isFinite(frames) || frames < 1 || frames > MAX_CLIP_FRAMES) {
    throw new Error(
      `A ${CLIP_SPECS[kind].label} clip of ${durationMs} ms would have ${frames} frames; at most ${MAX_CLIP_FRAMES}.`,
    );
  }
  return frames;
}

function fit(kind: ClipKind): string {
  const { width: w, height: h, fps } = CLIP_SPECS[kind];
  return (
    `fps=${fps},scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=lanczos,` +
    `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1`
  );
}

export interface ClipInputs {
  /** The concat list, relative to ffmpeg's working folder. */
  list: string;
  /** The piece's length in the list; the concat input is cut there. */
  durationMs: number;
  /** The title card PNG at the recording's frame size, or null for none. */
  titleCard: string | null;
  /** The file to write, relative to the working folder. */
  out: string;
}

/** The inputs and the filter graph up to one fitted video stream labelled `[v]`. */
function piece(
  kind: ClipKind,
  inputs: ClipInputs,
  pixels: string,
): { args: string[]; graph: string } {
  const spec = CLIP_SPECS[kind];
  const pieceS = (inputs.durationMs / 1000).toFixed(3);
  if (!inputs.titleCard) {
    return {
      args: ['-f', 'concat', '-t', pieceS, '-i', inputs.list],
      graph: `[0:v]${fit(kind)},format=${pixels}[v]`,
    };
  }
  return {
    args: [
      '-loop',
      '1',
      '-framerate',
      String(spec.fps),
      '-t',
      (TITLE_CARD_MS / 1000).toFixed(3),
      '-i',
      inputs.titleCard,
      '-f',
      'concat',
      '-t',
      pieceS,
      '-i',
      inputs.list,
    ],
    graph:
      `[0:v]${fit(kind)},format=${pixels}[card];[1:v]${fit(kind)},format=${pixels}[piece];` +
      `[card][piece]concat=n=2:v=1:a=0[v]`,
  };
}

/**
 * ffmpeg's argument lists for one clip, run in order, after the common ones `runFfmpeg` adds. An MP4 is one
 * command. A GIF is two: the first writes one palette for the whole clip, tuned to what moves
 * (`stats_mode=diff`), the second maps the frames onto it as they stream through.
 */
export function clipCommands(kind: ClipKind, inputs: ClipInputs): string[][] {
  const spec = CLIP_SPECS[kind];
  const frames = assertClipBounded(kind, inputs.durationMs, inputs.titleCard !== null);
  if (spec.format === 'gif') {
    const palette = `palette-${kind}.png`;
    const first = piece(kind, inputs, 'rgb24');
    const second = piece(kind, inputs, 'rgb24');
    const paletteInput = second.args.filter((a) => a === '-i').length;
    return [
      [
        ...first.args,
        '-filter_complex',
        `${first.graph};[v]palettegen=stats_mode=diff[out]`,
        '-map',
        '[out]',
        '-frames:v',
        '1',
        palette,
      ],
      [
        ...second.args,
        '-i',
        palette,
        '-filter_complex',
        // Ordered dither stays still between frames, where error diffusion would shimmer.
        `${second.graph};[v][${paletteInput}:v]paletteuse=dither=bayer:bayer_scale=3[out]`,
        '-map',
        '[out]',
        '-frames:v',
        String(frames),
        '-loop',
        '0',
        inputs.out,
      ],
    ];
  }
  const { args, graph } = piece(kind, inputs, 'yuv420p');
  return [
    [
      ...args,
      '-filter_complex',
      graph,
      '-map',
      '[v]',
      '-frames:v',
      String(frames),
      '-an',
      // x264's memory grows with its thread count, which defaults to 1.5x the cores: a 1080x1920 encode took
      // 1055 MiB on 28 cores and 442 MiB with 4 threads (ADR 0017).
      '-threads',
      '4',
      '-c:v',
      'libx264',
      '-preset',
      'medium',
      // Dense coloured text needs a low CRF to stay sharp; 18 is visually lossless for most pieces.
      '-crf',
      '18',
      '-profile:v',
      'high',
      '-level:v',
      '4.1',
      '-pix_fmt',
      'yuv420p',
      '-r',
      String(spec.fps),
      '-movflags',
      '+faststart',
      inputs.out,
    ],
  ];
}
