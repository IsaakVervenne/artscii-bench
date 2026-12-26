// Checks the production CSS after `vite build`: the page stylesheets sit inside `@layer base` and
// the theme rules outside every layer, as src/themes/layers.ts intends. The minifier may merge or move layer
// blocks, and a plugin that silently stopped wrapping would let page rules beat the themes again, so this
// looks at what was actually built. Run by `npm run build -w @artscii/web`.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const assets = path.resolve(import.meta.dirname, '../dist/assets');
const files = readdirSync(assets).filter((f) => f.endsWith('.css'));
if (files.length === 0) throw new Error(`no CSS in ${assets}; run vite build first`);
const css = files.map((f) => readFileSync(path.join(assets, f), 'utf8')).join('\n');

/** [start, end) of every `@layer base { … }` block, found by matching braces. */
function baseBlocks(text: string): [number, number][] {
  const blocks: [number, number][] = [];
  for (const m of text.matchAll(/@layer\s+base\s*\{/g)) {
    let depth = 1;
    let i = m.index + m[0].length;
    for (; i < text.length && depth > 0; i++) {
      if (text[i] === '{') depth++;
      else if (text[i] === '}') depth--;
    }
    blocks.push([m.index, i]);
  }
  return blocks;
}

const blocks = baseBlocks(css);
const inBase = (at: number) => blocks.some(([start, end]) => at > start && at < end);

const problems: string[] = [];
if (blocks.length === 0) problems.push('no @layer base block in the built CSS');

// One selector from each kind of page stylesheet: app-wide, a page, a component.
for (const selector of ['.app-header', '.results__filters', '.board__hosts', '.output-frame']) {
  const at = css.indexOf(selector);
  if (at < 0) problems.push(`${selector} is missing from the built CSS`);
  else if (!inBase(at)) problems.push(`${selector} is outside @layer base`);
}

// Every theme rule, wherever the minifier put it, stays unlayered.
const themeRules = [...css.matchAll(/\[data-theme=["']?(panel|wire)["']?\]/g)];
if (themeRules.length === 0) problems.push('no theme rules in the built CSS');
const layered = themeRules.filter((m) => inBase(m.index));
if (layered.length > 0) problems.push(`${layered.length} theme selectors are inside @layer base`);

if (problems.length > 0) {
  console.error(`check-layers: ${problems.join('; ')}`);
  process.exit(1);
}
console.log(
  `check-layers: page CSS in ${blocks.length} @layer base block(s), ${themeRules.length} theme selectors unlayered`,
);
