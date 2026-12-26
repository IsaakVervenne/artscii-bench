// Renders theme rules in Chromium where a token check cannot see them: where the focus ring lands on the score
// keys, and which rule wins when a page stylesheet and a theme style the same element. The page stylesheets go
// through the same `@layer base` wrapping as in the Vite build (./layers.ts) and are loaded after the themes,
// the order that made them win before the layers. Needs Playwright's Chromium
// (`npx playwright-core install chromium-headless-shell` once per machine).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BROWSER_CLOSE_HOOK_MS, closeBrowser } from '@artscii/capture/harness/close-browser';
import { inBaseLayer } from './layers.ts';

const SRC = path.resolve(import.meta.dirname, '..');
const read = (file: string) => readFileSync(path.join(SRC, file), 'utf8');

const THEME_CSS = ['tokens.css', 'panel.css', 'wire.css', 'wide.css']
  .map((f) => read(path.join('themes', f)))
  .join('\n');
const BASE_CSS = ['styles.css', 'pages/scoring/ScoringPage.css', 'pages/results/ResultsPage.css']
  .map((f) => inBaseLayer(read(f)))
  .join('\n');

const STATUSES = ['queued', 'running', 'done', 'failed', 'abandoned', 'needs-approval'];

// The markup ScoringPage and ResultsChart render, cut down to what the rules select on.
const BODY = `
<main>
  <form class="scoring__form">
    <fieldset>
      <legend>Composition</legend>
      <div class="scoring__points" role="radiogroup" aria-label="Composition">
        ${[1, 2, 3, 4, 5].map((p) => `<label><input type="radio" name="c" value="${p}">${p}</label>`).join('')}
      </div>
    </fieldset>
  </form>
  <p>
    <input type="checkbox" id="off" disabled>
    ${STATUSES.map((st) => `<span class="run-list__status" data-status="${st}">${st}</span>`).join(' ')}
    ${STATUSES.map((st) => `<span class="board__status" data-status="${st}">${st}</span>`).join(' ')}
  </p>
  <svg width="200" height="100">
    <a class="results-chart__bar" href="#bar">
      <rect class="results-chart__hit" x="0" y="0" width="40" height="100"></rect>
      <rect class="results-chart__mark" x="0" y="40" width="40" height="60"></rect>
    </a>
  </svg>
</main>`;

function luminance([r, g, b]: number[]): number {
  const channel = (c: number) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r!) + 0.7152 * channel(g!) + 0.0722 * channel(b!);
}

function contrast(a: number[], b: number[]): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

let browser: Browser;
let page: Page;

beforeAll(async () => {
  browser = await chromium.launch();
  page = await browser.newPage();
}, 60_000);

afterAll(async () => {
  await closeBrowser(browser);
}, BROWSER_CLOSE_HOOK_MS);

async function load(theme: string) {
  await page.setContent(
    `<!doctype html><html data-theme="${theme}"><head><style>${THEME_CSS}</style><style>${BASE_CSS}</style></head><body>${BODY}</body></html>`,
  );
}

interface Ring {
  style: string;
  width: number;
  offset: number;
  zIndex: string;
  ring: number[];
  behind: number[];
}

/** The focus ring of the picked score key and the colour it is drawn on. */
async function pickedKeyRing(): Promise<Ring> {
  return page.evaluate(() => {
    const rgb = (c: string) => (c.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
    const label = document.querySelector('label:has(input:checked)')!;
    const style = getComputedStyle(label);
    // Outside the key, the ring is drawn on whatever paints behind the key: the rail or the card.
    let behind: Element | null = label.parentElement;
    let colour = 'rgba(0, 0, 0, 0)';
    while (behind) {
      colour = getComputedStyle(behind).backgroundColor;
      if (!/rgba\(.*, 0\)$/.test(colour) && colour !== 'transparent') break;
      behind = behind.parentElement;
    }
    return {
      style: style.outlineStyle,
      width: parseFloat(style.outlineWidth),
      offset: parseFloat(style.outlineOffset),
      zIndex: style.zIndex,
      ring: rgb(style.outlineColor),
      behind: rgb(colour),
    };
  });
}

describe('theme rules in a browser', () => {
  // Keyboard scoring focuses the key it picks; a ring inside a bone key measured 2:1.
  for (const theme of ['panel', 'wire']) {
    it(`${theme}: the focus ring of a picked score key sits outside it and keeps 3:1`, async () => {
      await load(theme);
      await page.keyboard.press('Tab');
      await page.keyboard.press('ArrowRight');
      expect(await page.evaluate(() => document.activeElement?.getAttribute('value'))).toBe('2');
      const ring = await pickedKeyRing();
      expect(ring.style).toBe('solid');
      expect(ring.width).toBeGreaterThanOrEqual(2);
      expect(ring.offset).toBeGreaterThanOrEqual(2);
      expect(ring.zIndex).toBe('1');
      expect(contrast(ring.ring, ring.behind)).toBeGreaterThanOrEqual(3);
    });
  }

  // The DoD asks that adjacent status colours differ by at least 2:1 or by shape. In the control panel running,
  // done and needs-approval were all filled dots, 1.01:1 to 1.54:1 apart, so every pair of
  // statuses whose LEDs share a shape must be 2:1 apart in colour. A disabled checkbox is drawn with its own
  // edge, not faded with opacity.
  it('control panel: status LEDs of the same shape are at least 2:1 apart; disabled boxes are not faded', async () => {
    await load('panel');
    const leds = await page.evaluate(() =>
      [...document.querySelectorAll('.run-list__status')].map((el) => {
        const s = getComputedStyle(el, '::before');
        const filled = !/rgba\(.*, 0\)$/.test(s.backgroundColor);
        // A hollow ring is drawn by its inset shadow; its colour is the shadow's.
        const colour = filled ? s.backgroundColor : s.boxShadow;
        return {
          status: el.getAttribute('data-status')!,
          shape: `${s.width}x${s.height} r${s.borderRadius} ${s.clipPath} ${filled ? 'filled' : 'hollow'}`,
          rgb: (colour.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number),
        };
      }),
    );
    expect(leds.map((l) => l.status)).toEqual(STATUSES);
    const clashes: string[] = [];
    for (const [i, a] of leds.entries())
      for (const b of leds.slice(i + 1))
        if (a.shape === b.shape && contrast(a.rgb, b.rgb) < 2)
          clashes.push(`${a.status}/${b.status} ${contrast(a.rgb, b.rgb).toFixed(2)}:1`);
    expect(clashes).toEqual([]);
    for (const theme of ['panel', 'wire']) {
      await load(theme);
      expect(
        await page.evaluate(() => getComputedStyle(document.querySelector('#off')!).opacity),
      ).toBe('1');
    }
  });

  // On black, failed and needs-approval are 1.25:1 apart and running and abandoned 1.39:1, so in the wireframe
  // every status has its own marker shape, the same on the run list and the run board (seen in a review). The shapes are drawn with CSS, not glyphs: the bundled mono font is a Latin subset, and on Windows
  // the triangle, cross and diamond came from a fallback font at another weight.
  it('wireframe: every run status has its own drawn marker shape, the same on the run list and the board', async () => {
    await load('wire');
    const markers = await page.evaluate(() =>
      [...document.querySelectorAll('[data-status]')].map((el) => {
        const s = getComputedStyle(el, '::before');
        const filled = !/rgba\(.*, 0\)$/.test(s.backgroundColor);
        return {
          list: el.classList.contains('run-list__status'),
          status: el.getAttribute('data-status')!,
          content: s.content,
          shape: `${s.width}x${s.height} ${s.clipPath} ${filled ? 'filled' : `hollow ${s.boxShadow}`}`,
          box: `${s.width}x${s.height} ${s.marginLeft} ${s.marginRight}`,
        };
      }),
    );
    const list = new Map(markers.filter((m) => m.list).map((m) => [m.status, m.shape]));
    const board = new Map(markers.filter((m) => !m.list).map((m) => [m.status, m.shape]));
    expect([...list.keys()]).toEqual(STATUSES);
    expect(new Set(list.values()).size).toBe(STATUSES.length);
    expect(board).toEqual(list);
    // No glyph, so no fallback font; one box for all, so the words line up.
    for (const m of markers) expect(m.content).toBe('""');
    expect(new Set(markers.map((m) => m.box)).size).toBe(1);
  });

  // ResultsPage.css hides the outline of a focused bar; the themes show their ring. Same specificity, so
  // without the base layer the stylesheet that loads last would decide.
  it('a theme rule beats a page rule of the same specificity whatever the load order; plain keeps its own', async () => {
    const outline = async (theme: string) => {
      await load(theme);
      // The radio group is one tab stop; the bar is the next.
      await page.keyboard.press('Tab');
      await page.keyboard.press('Tab');
      return page.evaluate(() => {
        const bar = document.querySelector('.results-chart__bar')!;
        return {
          focused: bar.matches(':focus-visible'),
          style: getComputedStyle(bar).outlineStyle,
        };
      });
    };
    expect(await outline('plain')).toEqual({ focused: true, style: 'none' });
    expect(await outline('panel')).toEqual({ focused: true, style: 'solid' });
    expect(await outline('wire')).toEqual({ focused: true, style: 'solid' });
  });

  // A fieldset's UA min-inline-size is min-content, so in the launch form's two-column grid the Estimate card grew
  // to its per-account table and ran past the card above it. The host id never breaks, so this table is
  // wider than any half column: the card must keep to its column and the table scroll inside it.
  for (const theme of ['panel', 'wire']) {
    it(`${theme}: the launch estimate keeps to its column and its table scrolls inside the card`, async () => {
      const host = 'fake-host-with-a-name-far-longer-than-any-half-column-of-the-launch-form';
      const body = `
<section class="launch">
  <form class="launch__form">
    <fieldset><legend>Judges</legend><p>Judge this batch</p></fieldset>
    <fieldset id="estimate">
      <legend>Estimate</legend>
      <div class="launch__accounts-scroll">
        <table class="launch__accounts">
          <thead><tr><th>Account</th><th>Host</th><th>Worker turns</th><th>Judge runs</th><th>Limit</th><th>Waits</th></tr></thead>
          <tbody><tr>
            <td>Claude 3</td><td><span class="id-text">${host}</span></td><td>3</td><td>0</td>
            <td><span class="limit-summary"><span class="limit-badge" data-state="SAVE">SAVE</span>
              <span class="limit-summary__usage">5 h 93 %, week 55 %</span>
              <span class="limit-summary__reset">resets 2026-12-03 03:16</span></span></td>
            <td class="launch__waits">none, 1 at a time</td>
          </tr></tbody>
        </table>
      </div>
    </fieldset>
  </form>
</section>`;
      const css = ['pages/launch/LaunchPage.css', 'components/limits/LimitState.css']
        .map((f) => inBaseLayer(read(f)))
        .join('\n');
      // Its own page: the two-column grid needs the 1500 px viewport, the other tests keep the default one.
      const wide = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
      await wide.setContent(
        `<!doctype html><html data-theme="${theme}"><head><style>${THEME_CSS}</style><style>${css}</style></head><body>${body}</body></html>`,
      );
      const box = await wide.evaluate(() => {
        const right = (sel: string) => document.querySelector(sel)!.getBoundingClientRect().right;
        const scroll = document.querySelector('.launch__accounts-scroll')!;
        return {
          form: right('.launch__form'),
          estimate: right('#estimate'),
          scrolls: scroll.scrollWidth > scroll.clientWidth,
          page: document.documentElement.scrollWidth,
        };
      });
      await wide.close();
      expect(box.estimate).toBeLessThanOrEqual(box.form + 0.5);
      expect(box.scrolls).toBe(true);
      expect(box.page).toBeLessThanOrEqual(1500);
    });
  }

  // A launched run that fails, is abandoned or needs approval carries an error after its status. On one line it
  // pushed the run table up to 528 px past a 1500 px screen in the designed themes, with Output and Mistake? off
  // it. The error wraps now; the status word beside its marker stays whole.
  for (const theme of ['panel', 'wire']) {
    it(`${theme}: a long run error wraps inside the run table and the status word stays on one line`, async () => {
      const error =
        'the runner gave up after 3 claims: the T3 host did not answer within 600 s and the job lease expired ' +
        'before a thread id was reported, so the run was abandoned; retry it from the run board once the host is back';
      const cells = (status: string) => `
        <td><input type="checkbox" aria-label="Compare"></td>
        <td class="run-list__time"><span>2026-12-01</span> <span>14:03</span></td>
        <td class="run-list__prompt"><span class="id-text">particle-flower-with-a-long-slug@v1</span></td>
        <td class="run-list__target"><span class="id-text">claude-opus-5-5-20261120-extended</span>&nbsp;· claude</td>
        <td class="run-list__mode">agentic, web off, subagents off</td>
        <td class="run-list__status" data-status="${status}">${status}<span class="run-list__error">: ${error}</span></td>
        <td class="run-list__open"><a href="#o">Open</a></td>
        <td><div class="run-flag"><button type="button">Flag as entered by mistake</button></div></td>`;
      const body = `
<section class="run-list">
  <table>
    <thead><tr><th>Compare</th><th>Saved</th><th>Prompt</th><th>Target</th><th>Mode</th><th>Status</th><th>Output</th><th>Mistake?</th></tr></thead>
    <tbody>${['abandoned', 'needs-approval', 'failed'].map((st) => `<tr>${cells(st)}</tr>`).join('')}</tbody>
  </table>
</section>`;
      const css = inBaseLayer(read('pages/output/OutputPage.css'));
      const wide = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
      await wide.setContent(
        `<!doctype html><html data-theme="${theme}"><head><style>${THEME_CSS}</style><style>${css}</style></head><body>${body}</body></html>`,
      );
      const box = await wide.evaluate(() => {
        const lines = (node: Node) => {
          const range = document.createRange();
          range.selectNodeContents(node);
          return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
        };
        const statuses = [...document.querySelectorAll('.run-list__status')];
        return {
          page: document.documentElement.scrollWidth,
          table: document.querySelector('.run-list table')!.getBoundingClientRect().right,
          wordLines: statuses.map((td) => lines(td.firstChild!)),
          errorLines: statuses.map((td) => lines(td.querySelector('.run-list__error')!)),
        };
      });
      await wide.close();
      expect(box.page).toBeLessThanOrEqual(1500);
      expect(box.table).toBeLessThanOrEqual(1500);
      expect(box.wordLines).toEqual([1, 1, 1]);
      for (const n of box.errorLines) expect(n).toBeGreaterThan(1);
    });
  }
});
