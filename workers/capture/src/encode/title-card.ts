// The optional title card before a clip: the prompt's title and the target's label on a dark card with a band of
// characters. Drawn on a canvas in a context of its own, like the contact sheet (stills/compose.ts); the text
// goes in as an argument, never as markup, and the context aborts every request.
import type { Browser } from 'playwright-core';

// Plain JavaScript in a string, because this package type-checks without DOM types.
const CARD_SCRIPT = `
window.artsciiTitleCard = function (job) {
  const { width: W, height: H, title, subtitle } = job;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#06060a';
  ctx.fillRect(0, 0, W, H);

  // A band of characters along the top and bottom edges, coloured across the width.
  const ramp = ' .:-=+*#%@';
  const cell = Math.round(W / 48);
  ctx.font = 'bold ' + cell + 'px monospace';
  ctx.textBaseline = 'top';
  const rows = Math.max(2, Math.round(H * 0.1 / cell));
  for (let r = 0; r < rows; r++) {
    for (let x = 0; x * cell < W; x++) {
      const v = (Math.sin(x * 0.45 + r * 1.3) + Math.cos(x * 0.17 - r * 0.7) + 2) / 4;
      const ch = ramp[Math.min(ramp.length - 1, Math.floor(v * ramp.length))];
      const fade = 1 - r / rows;
      ctx.fillStyle = 'hsla(' + Math.round(150 + (x * cell / W) * 170) + ', 85%, 62%, ' + fade.toFixed(2) + ')';
      ctx.fillText(ch, x * cell, r * cell);
      ctx.fillText(ch, x * cell, H - (r + 1) * cell);
    }
  }

  const wrap = (text, font, max) => {
    ctx.font = font;
    const words = text.split(/\\s+/).filter(Boolean);
    const lines = [];
    let line = '';
    for (const word of words) {
      const next = line ? line + ' ' + word : word;
      if (ctx.measureText(next).width <= max || !line) line = next;
      else { lines.push(line); line = word; }
    }
    if (line) lines.push(line);
    return lines.slice(0, 4);
  };

  const titleSize = Math.round(Math.min(W * (H > W ? 0.09 : 0.075), H * 0.12));
  const subSize = Math.round(titleSize * 0.45);
  const titleFont = 'bold ' + titleSize + 'px monospace';
  const subFont = subSize + 'px monospace';
  const titleLines = wrap(title, titleFont, W * 0.84);
  const subLines = subtitle ? wrap(subtitle, subFont, W * 0.84) : [];
  const gap = subLines.length ? titleSize * 0.6 : 0;
  const total = titleLines.length * titleSize * 1.15 + gap + subLines.length * subSize * 1.3;
  let y = (H - total) / 2;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.font = titleFont;
  ctx.fillStyle = '#f2f4ff';
  for (const l of titleLines) { ctx.fillText(l, W / 2, y); y += titleSize * 1.15; }
  y += gap;
  ctx.font = subFont;
  ctx.fillStyle = '#9aa3c7';
  for (const l of subLines) { ctx.fillText(l, W / 2, y); y += subSize * 1.3; }
  return c.toDataURL('image/png').slice('data:image/png;base64,'.length);
};
`;

interface CardJob {
  width: number;
  height: number;
  title: string;
  subtitle: string;
}

/** A PNG of `size` with the title and subtitle. */
export async function renderTitleCard(
  browser: Browser,
  size: { width: number; height: number },
  text: { title: string; subtitle: string },
): Promise<Buffer> {
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
  try {
    await context.route('**/*', (route) => route.abort('blockedbyclient'));
    const page = await context.newPage();
    await page.setContent('<!DOCTYPE html><title>title card</title>');
    await page.addScriptTag({ content: CARD_SCRIPT });
    const job: CardJob = { ...size, ...text };
    const b64 = await page.evaluate(
      (j) =>
        (globalThis as unknown as { artsciiTitleCard(j: CardJob): string }).artsciiTitleCard(j),
      job,
    );
    return Buffer.from(b64, 'base64');
  } finally {
    await context.close().catch(() => undefined);
  }
}
