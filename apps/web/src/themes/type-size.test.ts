import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// No text in a designed theme is smaller than 12 CSS px on the target screens: 1500 and 2000 px wide get a 15 px root, 2560 px a 16 px root. A design review measured
// labels at 11.25 px (0.75rem) and 11.8 px (0.7857rem) on the laptop sizes. This reads every font size the
// theme files declare in rem or px; sizes in em depend on their parent and are measured in a browser instead.

const MIN_PX = 12;
const TARGET_ROOTS = [15, 16];

/** Every font size the stylesheet declares, from `font-size`, the `font` shorthand and the label tokens. */
function declaredSizes(file: string): string[] {
  const css = readFileSync(path.resolve(import.meta.dirname, file), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  );
  const sizes: string[] = [];
  for (const m of css.matchAll(/(?:^|[;{\s])(font-size|font|--[\w-]*label)\s*:\s*([^;]+);/g)) {
    const value = m[2]!.trim();
    if (m[1] === 'font-size') {
      sizes.push(value);
      continue;
    }
    // In the shorthand the size is the first length, before an optional /line-height.
    const size = /(max\([^)]*\)|[\d.]+(?:rem|px|em))(?:\/[\d.]+)?\s/.exec(`${value} `);
    if (size) sizes.push(size[1]!);
  }
  return sizes;
}

/** The size in px at this root, or null for a size this check cannot know (em, %, keywords, var()). */
function px(size: string, root: number): number | null {
  const max = /^max\((.*)\)$/.exec(size);
  if (max) {
    const parts = max[1]!.split(',').map((p) => px(p.trim(), root));
    return parts.some((p) => p === null) ? null : Math.max(...(parts as number[]));
  }
  const n = /^([\d.]+)(rem|px)$/.exec(size);
  if (!n) return null;
  return n[2] === 'px' ? Number(n[1]) : Number(n[1]) * root;
}

describe('type size', () => {
  it('reads sizes from declarations and the shorthand', () => {
    expect(px('max(12px, 0.75rem)', 15)).toBe(12);
    expect(px('0.75rem', 15)).toBe(11.25);
    expect(px('0.92em', 15)).toBeNull();
  });

  for (const theme of ['panel', 'wire']) {
    it(`${theme}: no declared font size is below ${MIN_PX} px on the target screens`, () => {
      const sizes = declaredSizes(`${theme}.css`);
      expect(sizes.length).toBeGreaterThan(20);
      const small = sizes.flatMap((s) =>
        TARGET_ROOTS.map((root) => ({ s, root, v: px(s, root) })).filter(
          ({ v }) => v !== null && v < MIN_PX - 1e-9,
        ),
      );
      expect(small.map(({ s, root, v }) => `${s} at a ${root} px root: ${v} px`)).toEqual([]);
    });
  }
});
