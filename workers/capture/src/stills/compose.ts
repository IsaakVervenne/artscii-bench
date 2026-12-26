import type { Browser } from 'playwright-core';
import type { CapturePlan } from '@artscii/shared/captures';
import type { Frame } from './realtime.ts';

/** Space around and between the tiles of a contact sheet, in px. */
export const SHEET_GAP = 8;

export interface Composed {
  thumb: Buffer;
  sheet: Buffer;
}

export function sheetSize(plan: CapturePlan): { width: number; height: number } {
  const rows = Math.ceil(plan.sheetTimesMs.length / plan.sheetColumns);
  return {
    width: SHEET_GAP + plan.sheetColumns * (plan.tile.width + SHEET_GAP),
    height: SHEET_GAP + rows * (plan.tile.height + SHEET_GAP),
  };
}

// Runs in the composing page. Plain JavaScript in a string, because the packages that import this module
// type-check without DOM types. It scales with the canvas, so no image library (and no native binary) is needed.
const COMPOSE_SCRIPT = `
window.artsciiCompose = async function (job) {
  const load = (b64) => new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('a frame did not decode'));
    img.src = 'data:image/png;base64,' + b64;
  });
  const toBase64 = (canvas) => canvas.toDataURL('image/png').slice('data:image/png;base64,'.length);
  const canvas = (w, h) => {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    return [c, ctx];
  };
  const { tile, columns, gap } = job;

  const [thumbCanvas, thumbCtx] = canvas(tile.width, tile.height);
  thumbCtx.drawImage(await load(job.thumb), 0, 0, tile.width, tile.height);

  const images = await Promise.all(job.frames.map((f) => load(f.b64)));
  const rows = Math.ceil(images.length / columns);
  const [sheetCanvas, ctx] = canvas(gap + columns * (tile.width + gap), gap + rows * (tile.height + gap));
  ctx.fillStyle = '#111';
  ctx.fillRect(0, 0, sheetCanvas.width, sheetCanvas.height);
  ctx.font = '12px monospace';
  ctx.textBaseline = 'bottom';
  images.forEach((img, i) => {
    const x = gap + (i % columns) * (tile.width + gap);
    const y = gap + Math.floor(i / columns) * (tile.height + gap);
    ctx.drawImage(img, x, y, tile.width, tile.height);
    const label = (job.frames[i].atMs / 1000).toFixed(2) + ' s';
    const w = ctx.measureText(label).width + 8;
    ctx.fillStyle = 'rgba(0, 0, 0, 0.7)';
    ctx.fillRect(x, y + tile.height - 18, w, 18);
    ctx.fillStyle = '#fff';
    ctx.fillText(label, x + 4, y + tile.height - 3);
  });
  return { thumb: toBase64(thumbCanvas), sheet: toBase64(sheetCanvas) };
};
`;

interface ComposeJob {
  thumb: string;
  frames: { atMs: number; b64: string }[];
  tile: CapturePlan['tile'];
  columns: number;
  gap: number;
}

/**
 * The thumbnail and the contact sheet, drawn in a canvas of their own context: nothing of the output runs
 * there, and that context aborts every request too, though it only ever reads `data:` URLs.
 */
export async function composeStills(
  browser: Browser,
  plan: CapturePlan,
  frames: readonly Frame[],
): Promise<Composed> {
  const at = (ms: number): Frame => {
    const frame = frames.find((f) => f.plannedMs === ms);
    if (!frame) throw new Error(`No frame was taken at ${ms} ms.`);
    return frame;
  };
  const job: ComposeJob = {
    thumb: at(plan.thumbTimeMs).png.toString('base64'),
    frames: plan.sheetTimesMs.map((ms) => {
      const frame = at(ms);
      return { atMs: frame.atMs, b64: frame.png.toString('base64') };
    }),
    tile: plan.tile,
    columns: plan.sheetColumns,
    gap: SHEET_GAP,
  };
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
  try {
    await context.route('**/*', (route) => route.abort('blockedbyclient'));
    const page = await context.newPage();
    await page.setContent('<!DOCTYPE html><title>compose</title>');
    await page.addScriptTag({ content: COMPOSE_SCRIPT });
    const result = await page.evaluate(
      (j) =>
        (
          globalThis as unknown as {
            artsciiCompose(j: ComposeJob): Promise<{ thumb: string; sheet: string }>;
          }
        ).artsciiCompose(j),
      job,
    );
    return {
      thumb: Buffer.from(result.thumb, 'base64'),
      sheet: Buffer.from(result.sheet, 'base64'),
    };
  } finally {
    await context.close().catch(() => undefined);
  }
}
