import { describe, expect, it } from 'vitest';
import { inBaseLayer, isBaseStylesheet } from './layers.ts';

describe('base layer', () => {
  it('takes the app stylesheets outside src/themes, in Vite ids as written on Windows and POSIX', () => {
    expect(isBaseStylesheet('C:/repo/apps/web/src/pages/results/ResultsPage.css')).toBe(true);
    expect(isBaseStylesheet(String.raw`C:\repo\apps\web\src\styles.css`)).toBe(true);
    expect(isBaseStylesheet('/repo/apps/web/src/components/OutputFrame.css?direct')).toBe(true);
  });

  it('leaves the themes, other packages and non-CSS modules alone', () => {
    expect(isBaseStylesheet('/repo/apps/web/src/themes/panel.css')).toBe(false);
    expect(isBaseStylesheet('/repo/apps/web/src/themes/wide.css')).toBe(false);
    expect(isBaseStylesheet('/repo/node_modules/@fontsource/inter/400.css')).toBe(false);
    expect(isBaseStylesheet('/repo/apps/web/src/pages/results/ResultsPage.tsx')).toBe(false);
  });

  // `import css from './x.css?raw'` and friends become JS modules; wrapped, they would break the build.
  it('leaves a stylesheet imported with a query alone', () => {
    for (const query of ['raw', 'url', 'inline', 'used', 'raw&lang.css']) {
      expect(isBaseStylesheet(`/repo/apps/web/src/styles.css?${query}`)).toBe(false);
    }
  });

  it('wraps the stylesheet whole', () => {
    expect(inBaseLayer('a { color: red; }')).toBe('@layer base {\na { color: red; }\n}\n');
  });

  // Inside a layer block the browser drops them silently, so the build refuses them instead.
  it('refuses @import and @charset, but not the words in a comment', () => {
    expect(() => inBaseLayer("@import './other.css';\na { color: red; }")).toThrow(/@import/);
    expect(() => inBaseLayer('@charset "utf-8";\na { color: red; }')).toThrow(/@charset/);
    expect(inBaseLayer('/* no @import here */ a { color: red; }')).toContain('@layer base');
  });
});
