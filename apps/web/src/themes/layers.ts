/**
 * Cascade layers for the UI themes. Every stylesheet of the app outside `src/themes/` (styles.css,
 * the page and component styles) goes into `@layer base`; the theme stylesheets stay unlayered. Unlayered rules
 * beat layered ones whatever their specificity or load order, so a theme rule always overrides the plain rule it
 * restyles: `.results-chart__bar:focus-visible { outline: none }` in a page stylesheet no longer wins or loses
 * by where Vite happens to put it. Plain itself has no theme rules, so it renders as before.
 *
 * The wrapping is done by the Vite plugin in ../../vite.config.ts, so a new page stylesheet lands in the base
 * layer without anyone having to remember it; scripts/check-layers.ts checks the production CSS after the build.
 *
 * `!important` is no way out for either side: important declarations reverse the layer order, so an
 * `!important` in a page stylesheet beats every theme rule, the theme's own `!important` included.
 */

export const BASE_LAYER = 'base';

/**
 * Whether a Vite module id is one of the app's own non-theme stylesheets, imported as a stylesheet. An id with
 * a query (`?raw`, `?url`, `?inline`, …) asks Vite for something else, often a JS module, and is left alone;
 * only `?direct`, the same CSS requested by a <link>, is wrapped too.
 */
export function isBaseStylesheet(id: string): boolean {
  const [path = '', query] = id.split('?', 2);
  if (query !== undefined && query !== 'direct') return false;
  const file = path.replaceAll('\\', '/');
  if (!file.endsWith('.css')) return false;
  if (file.includes('/node_modules/')) return false;
  return /\/apps\/web\/src\//.test(file) && !/\/apps\/web\/src\/themes\//.test(file);
}

/**
 * The stylesheet inside `@layer base`. `@import` and `@charset` are only valid at the top of a stylesheet, not
 * inside a layer block, where the browser drops them without a word; such a stylesheet is refused instead.
 */
export function inBaseLayer(css: string): string {
  const statement = /@(import|charset)\b/.exec(css.replace(/\/\*[\s\S]*?\*\//g, ''));
  if (statement) {
    throw new Error(
      `@${statement[1]} cannot go inside @layer ${BASE_LAYER}: import that stylesheet from a component instead`,
    );
  }
  return `@layer ${BASE_LAYER} {\n${css}\n}\n`;
}
