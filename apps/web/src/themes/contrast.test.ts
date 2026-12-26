import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// WCAG 2.2 contrast of the designed themes, computed from the token block at the top of each stylesheet. A
// review found labels at 2.7:1 and a focus ring at 2.5:1 that looked fine on a good screen; this keeps the
// colours from sliding back. Text needs 4.5:1 (AA, small text); borders of controls, the focus ring, status
// markers, the bar of an overridden setting and chart bars need 3:1 (non-text contrast). Every colour that
// means something has a pair here; a colour that is only decoration (the panel's LED orange) does not.

const TEXT = 4.5;
const UI = 3;

/** The custom properties of the first `:root[data-theme='<id>'] { … }` block, as written. */
function tokens(theme: string): Map<string, string> {
  const css = readFileSync(path.resolve(import.meta.dirname, `${theme}.css`), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  );
  const head = `:root[data-theme='${theme}'] {`;
  const start = css.indexOf(head);
  if (start < 0) throw new Error(`${theme}.css has no ${head} block`);
  const body = css.slice(start + head.length, css.indexOf('\n}', start));
  const map = new Map<string, string>();
  for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) map.set(m[1]!, m[2]!.trim());
  return map;
}

/** A token's colour as #rrggbb, following var() references inside the same block. */
function colour(map: Map<string, string>, name: string, seen: string[] = []): string {
  const value = map.get(name);
  if (value === undefined) throw new Error(`token ${name} is not set`);
  const ref = /^var\((--[\w-]+)\)$/.exec(value);
  if (ref) {
    if (seen.includes(ref[1]!)) throw new Error(`token cycle at ${name}`);
    return colour(map, ref[1]!, [...seen, name]);
  }
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value);
  if (!hex) throw new Error(`token ${name} is not a plain colour: ${value}`);
  const h = hex[1]!;
  return h.length === 3 ? `#${[...h].map((c) => c + c).join('')}` : `#${h}`;
}

function luminance(hex: string): number {
  const channel = (i: number) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

interface Check {
  fg: string[];
  bg: string[];
  min: number;
}

function failures(theme: string, checks: Check[]): string[] {
  const map = tokens(theme);
  const out: string[] = [];
  for (const { fg, bg, min } of checks) {
    for (const f of fg) {
      for (const b of bg) {
        const ratio = contrast(colour(map, f), colour(map, b));
        if (ratio < min) out.push(`${f} on ${b}: ${ratio.toFixed(2)}:1, needs ${min}:1`);
      }
    }
  }
  return out;
}

/** Blends `fg` at `alpha` over `bg`, as the browser paints `color-mix(in srgb, fg N%, transparent)` on a page. */
function over(fg: string, alpha: number, bg: string): string {
  const ch = (h: string, i: number) => parseInt(h.slice(i, i + 2), 16);
  return `#${[1, 3, 5]
    .map((i) =>
      Math.round(ch(fg, i) * alpha + ch(bg, i) * (1 - alpha))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
}

// Plain sets no page colours of its own: the page and its text are the browser's Canvas and CanvasText for the
// system scheme. Chromium paints #fff / #000 in light and #121212 / #fff in dark; Firefox's dark page is
// #1c1b22. These are the surfaces plain's tokens have to hold on.
const PLAIN_SURFACES = {
  light: { '--page': '#ffffff', '--ink': '#000000' },
  dark: { '--page': '#121212', '--ink': '#ffffff' },
  'dark-firefox': { '--page': '#1c1b22', '--ink': '#fbfbfe' },
} as const;
type PlainScheme = keyof typeof PLAIN_SURFACES;

/**
 * Plain's tokens for one scheme: the top `:root { … }` block of tokens.css, the
 * `@media (prefers-color-scheme: dark)` block over it for dark, and the browser surfaces above. `--warn-tint` is
 * the 12 % warn background of the flag notes (TurnMetrics.css, OutputPage.css) on the page.
 */
function plainTokens(scheme: PlainScheme): Map<string, string> {
  const css = readFileSync(path.resolve(import.meta.dirname, 'tokens.css'), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  );
  const block = (from: number) => {
    const start = css.indexOf(':root {', from);
    if (start < 0) throw new Error('tokens.css has no :root block after ' + from);
    return css.slice(start, css.indexOf('}', start));
  };
  const map = new Map<string, string>();
  const read = (body: string) => {
    for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) map.set(m[1]!, m[2]!.trim());
  };
  read(block(0));
  if (scheme !== 'light') {
    const media = css.indexOf('@media (prefers-color-scheme: dark)');
    if (media < 0) throw new Error('tokens.css has no dark block');
    read(block(media));
  }
  for (const [k, v] of Object.entries(PLAIN_SURFACES[scheme])) map.set(k, v);
  map.set('--warn-tint', over(colour(map, '--color-warn'), 0.12, map.get('--page')!));
  return map;
}

function plainFailures(scheme: PlainScheme, checks: Check[]): string[] {
  const map = plainTokens(scheme);
  const out: string[] = [];
  for (const { fg, bg, min } of checks) {
    for (const f of fg) {
      for (const b of bg) {
        const ratio = contrast(colour(map, f), colour(map, b));
        if (ratio < min) out.push(`${scheme}: ${f} on ${b}: ${ratio.toFixed(2)}:1, needs ${min}:1`);
      }
    }
  }
  return out;
}

// Pages and the components they share (the limit state): plain shows both as written.
const PAGE_DIRS = ['pages', 'components'].map((d) => path.resolve(import.meta.dirname, '..', d));

/** Every stylesheet of the pages and components, which plain shows as written (the themes override them). */
function pageStylesheets(): { file: string; css: string }[] {
  return PAGE_DIRS.flatMap((dir) =>
    readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.css'))
      .map((f) => ({
        file: `${path.basename(dir)}/${f.replaceAll('\\', '/')}`,
        css: readFileSync(path.join(dir, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, ''),
      })),
  );
}

const SERIES = [1, 2, 3, 4, 5, 6, 7, 8]
  .map((n) => `--results-series-${n}`)
  .concat('--results-series-other');

/**
 * Bars of neighbouring targets stand side by side, so each adjacent pair of series (and the eighth beside the
 * "other" of a ninth target) needs 2:1 between them. Hue alone did not do it: a review measured
 * 1.01:1 to 1.28:1 between most neighbours.
 */
function adjacentSeriesFailures(theme: string): string[] {
  const map = tokens(theme);
  const out: string[] = [];
  for (let i = 1; i < SERIES.length; i++) {
    const ratio = contrast(colour(map, SERIES[i - 1]!), colour(map, SERIES[i]!));
    if (ratio < 2)
      out.push(`${SERIES[i - 1]} beside ${SERIES[i]}: ${ratio.toFixed(2)}:1, needs 2:1`);
  }
  return out;
}

describe('theme contrast', () => {
  it('computes the WCAG ratio', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrast('#767676', '#ffffff')).toBeCloseTo(4.54, 2);
  });

  // Warn, info and ok-ink sat at 3.7 to 4.3:1 as text on white and --color-ok at 2.9:1 as a border;
  // on the dark page ok-ink and danger fell below 4.5:1.
  it.each(Object.keys(PLAIN_SURFACES) as PlainScheme[])(
    'plain (%s): status text, status borders and dimmed text are readable',
    (scheme) => {
      const ink = ['--color-danger', '--color-warn', '--color-ok-ink', '--color-info'];
      expect(
        plainFailures(scheme, [
          // State words, warnings, hints and statuses on the launch dialog, the run board, the run list, the
          // output page's flags, the scoring page and the limit state (components/limits/LimitState.css).
          { fg: ink, bg: ['--page'], min: TEXT },
          // The text inside the warn-tinted notes (flagged output, subagents while off).
          { fg: ['--ink'], bg: ['--warn-tint'], min: TEXT },
          // Borders that carry a status: ok on a scored queue and the token in use (settings), warn on the notes
          // and the fake-host box, ok-ink and danger on the host cards, danger on the sign-in error, info on the
          // marked batch, all on the page (WCAG 1.4.11).
          { fg: ['--color-ok', ...ink], bg: ['--page'], min: UI },
          { fg: ['--color-warn'], bg: ['--warn-tint'], min: UI },
        ]),
      ).toEqual([]);

      const map = plainTokens(scheme);
      const page = map.get('--page')!;
      // Hints, meta labels and flagged runs dim the text with color-mix(currentColor N%), not opacity, so a
      // link or a status word inside keeps its own colour. The lowest N, and the one nesting (a settings meta
      // inside a settings hint), still have to read as text.
      const mixes = pageStylesheets().flatMap(({ css }) =>
        [
          ...css.matchAll(
            /(?<![\w-])color:\s*color-mix\(in srgb, currentColor (\d+)%, transparent\)/g,
          ),
        ].map((m) => Number(m[1])),
      );
      expect(mixes.length).toBeGreaterThan(0);
      for (const alpha of [Math.min(...mixes) / 100, 0.75 * 0.85]) {
        const dimmed = over(map.get('--ink')!, alpha, page);
        expect(contrast(dimmed, page), `text at ${alpha}`).toBeGreaterThanOrEqual(TEXT);
      }
    },
  );

  // Opacity dims everything inside, so a link, a warning or a failed status in a dimmed hint or row fell to
  // 2.5 to 4.4:1. Text is dimmed with a colour; opacity is left for marks that are not text.
  it('page stylesheets dim no text with opacity', () => {
    // The fullscreen controls fade between hidden and shown; they never rest dimmed.
    const allowed = ['.results-chart__mark', '.output-frame__controls'];
    const found = pageStylesheets().flatMap(({ file, css }) =>
      [...css.matchAll(/([^{}]+)\{([^{}]*\bopacity\s*:[^{}]*)\}/g)]
        .map((m) => m[1]!.trim())
        .filter((selector) => !allowed.some((a) => selector.includes(a)))
        .map((selector) => `${file}: ${selector}`),
    );
    expect(found).toEqual([]);
  });

  it('control panel: text, labels, control edges, LEDs, focus ring and chart bars are readable', () => {
    // The fullscreen controls' plate carries keys and their focus ring like the face does.
    const surfaces = ['--panel-face', '--panel-raised', '--panel-sunk', '--fullscreen-controls-bg'];
    expect(
      failures('panel', [
        // The focus ring sits on the rail beside a key, and a ticked checkbox is filled with the same ink.
        { fg: ['--panel-ink', '--panel-ink-2', '--panel-accent-ink'], bg: surfaces, min: TEXT },
        // Fields, keys, checkboxes and the score rail sit on all three surfaces.
        { fg: ['--panel-line-control'], bg: surfaces, min: UI },
        // The accent where it means something: the nav LED (on a raised key), the bar beside an overridden
        // setting (--line-strong), the edge of a flagged output and the ring of a marked batch.
        {
          fg: ['--panel-accent-mark', '--line-strong'],
          bg: ['--panel-face', '--panel-raised'],
          min: UI,
        },
        // Status LEDs of the run list, the run board and the host plates.
        {
          fg: [
            '--color-ok',
            '--panel-led-run',
            '--panel-led-idle',
            '--color-danger',
            '--color-warn',
          ],
          bg: ['--panel-face', '--panel-raised'],
          min: UI,
        },
        // Disabled text is exempt from WCAG, but it still has to read, also in a disabled (recessed) field.
        { fg: ['--panel-ink-3'], bg: surfaces, min: 3.4 },
        // A disabled key's or checkbox's edge is exempt too; it sits on the face or a plate, at least 2:1.
        { fg: ['--panel-line-disabled'], bg: ['--panel-face', '--panel-raised'], min: 2 },
        {
          fg: ['--color-danger', '--color-warn', '--color-ok-ink', '--color-info'],
          bg: ['--panel-face', '--panel-raised'],
          min: TEXT,
        },
        { fg: ['--results-ink-2'], bg: ['--panel-face'], min: TEXT },
        {
          fg: ['--panel-accent-lit', '--panel-key-ink'],
          bg: ['--panel-key-dark-top', '--panel-key-dark-bottom'],
          min: TEXT,
        },
        { fg: ['--screen-ink'], bg: ['--screen-bg'], min: TEXT },
        { fg: SERIES, bg: ['--panel-face'], min: UI },
      ]),
    ).toEqual([]);
  });

  it('adjacent chart series keep 2:1 between them in both themes', () => {
    expect(adjacentSeriesFailures('panel')).toEqual([]);
    expect(adjacentSeriesFailures('wire')).toEqual([]);
  });

  it('wireframe: text, labels, control borders, focus ring and chart bars are readable', () => {
    const surfaces = ['--wire-bg', '--wire-card', '--wire-card-2', '--fullscreen-controls-bg'];
    expect(
      failures('wire', [
        { fg: ['--wire-ink', '--wire-ink-2', '--wire-accent-ink'], bg: surfaces, min: TEXT },
        // Placeholders, disabled text and the nav arrows use ink-3, also on a hovered row.
        { fg: ['--wire-ink-3'], bg: surfaces, min: TEXT },
        {
          fg: ['--color-danger', '--color-warn', '--color-ok-ink', '--color-info'],
          bg: ['--wire-bg', '--wire-card'],
          min: TEXT,
        },
        { fg: ['--results-ink-2'], bg: ['--wire-card'], min: TEXT },
        { fg: ['--wire-bg'], bg: ['--wire-bone'], min: TEXT },
        { fg: ['--screen-ink'], bg: ['--screen-bg'], min: TEXT },
        // Control borders, and cobalt as a marker: the running status, a ticked box, the current page, the
        // bar beside an overridden setting (--line-strong) and a marked batch.
        { fg: ['--wire-line-control', '--wire-accent', '--line-strong'], bg: surfaces, min: UI },
        // A disabled control's border is exempt, but the control must still be seen: at least 2:1.
        { fg: ['--wire-line-disabled'], bg: surfaces, min: 2 },
        { fg: SERIES, bg: ['--wire-card'], min: UI },
      ]),
    ).toEqual([]);
  });
});
