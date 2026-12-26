import { describe, expect, it } from 'vitest';
import {
  decodeCharRefs,
  injectShim,
  prepareOutputHtml,
  SHIM_SCRIPT,
  stripMetaRefresh,
} from './shim.ts';

const BOM = String.fromCharCode(0xfeff);

/** Far above what these inputs take (under 0.3 s) and far below what a slow pattern took (about 10 s or more). */
const SLOW_MS = 5000;
function elapsed(run: () => unknown): number {
  const start = performance.now();
  run();
  return performance.now() - start;
}

describe('injectShim', () => {
  it('puts the shim right after the opening <head> tag and keeps the doctype first', () => {
    const html =
      '<!DOCTYPE html>\n<html lang="en">\n<head data-x="a>b">\n<title>t</title></head><body></body></html>';
    const out = injectShim(html);
    expect(out.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(out).toContain(`<head data-x="a>b">${SHIM_SCRIPT}\n<title>`);
  });

  it('does not mistake <header> for <head>', () => {
    const out = injectShim('<!doctype html><html><body><header>x</header></body></html>');
    expect(out).toBe(
      `<!doctype html><html><head>${SHIM_SCRIPT}</head><body><header>x</header></body></html>`,
    );
  });

  it('creates a <head> after the doctype when the page has none', () => {
    const out = injectShim(
      '<!DOCTYPE html><meta charset="utf-8"><canvas></canvas><script>1</script>',
    );
    expect(out).toBe(
      `<!DOCTYPE html><head>${SHIM_SCRIPT}</head><meta charset="utf-8"><canvas></canvas><script>1</script>`,
    );
  });

  it('keeps a byte order mark and leading comments before the doctype', () => {
    const out = injectShim(`${BOM}<!-- piece --> <!DOCTYPE html><html><head></head></html>`);
    expect(out).toBe(
      `${BOM}<!-- piece --> <!DOCTYPE html><html><head>${SHIM_SCRIPT}</head></html>`,
    );
  });

  it('ignores a <head> string that only appears after the first script', () => {
    const html = '<!DOCTYPE html><script>const s = "<head>";</script>';
    expect(injectShim(html)).toBe(
      `<!DOCTYPE html><head>${SHIM_SCRIPT}</head><script>const s = "<head>";</script>`,
    );
  });

  it('puts the shim ahead of an element that comes before a late <head>', () => {
    // The parser creates the head before <img>, so the onerror would run before a shim placed later.
    const html = '<!DOCTYPE html><img src=x onerror="go()"><head></head>';
    expect(injectShim(html)).toBe(
      `<!DOCTYPE html><head>${SHIM_SCRIPT}</head><img src=x onerror="go()"><head></head>`,
    );
  });

  it('skips comments the way the tokenizer ends them', () => {
    expect(injectShim('<!DOCTYPE html>\n<!-- a piece -->\n<html><head></head></html>')).toBe(
      `<!DOCTYPE html>\n<!-- a piece -->\n<html><head>${SHIM_SCRIPT}</head></html>`,
    );
    // `<!-->` is a whole comment, so the script after it runs; the shim must come before it.
    const abrupt = '<!DOCTYPE html><!--><script>go()</script>--><head></head>';
    expect(injectShim(abrupt)).toBe(
      `<!DOCTYPE html><head>${SHIM_SCRIPT}</head><!--><script>go()</script>--><head></head>`,
    );
    const bang = injectShim('<!DOCTYPE html><!-- x --!><script>go()</script>--><head></head>');
    expect(bang.indexOf(SHIM_SCRIPT)).toBeLessThan(bang.indexOf('go()'));
  });

  it('does not stretch a comment over a script to reach a later doctype', () => {
    for (const html of [
      '<!--a--><script>go()</script><!--b--><!DOCTYPE html><p>',
      '<!--><script>go()</script>--><!DOCTYPE html><p>',
      '<!--a--!><script>go()</script><!--b--><!DOCTYPE html><p>',
    ]) {
      expect(injectShim(html)).toBe(`<head>${SHIM_SCRIPT}</head>${html}`);
    }
  });

  it('stays fast on a row of comments without a doctype', { timeout: 60_000 }, () => {
    for (const row of ['<!--a-->'.repeat(31), '<!-->'.repeat(31), '<!--a-->'.repeat(100_000)]) {
      expect(elapsed(() => injectShim(`${row}<html>`))).toBeLessThan(SLOW_MS);
      expect(injectShim(`${row}<html><p>`)).toBe(`${row}<html><head>${SHIM_SCRIPT}</head><p>`);
    }
  });

  it('reads a quote inside an attribute name as the browser does', () => {
    // `a"` is an attribute name, so the tag ends at the first `>` and <head> follows.
    const html = '<!DOCTYPE html><html a"><head></head><p>"</p></html>';
    expect(injectShim(html)).toBe(
      `<!DOCTYPE html><html a"><head>${SHIM_SCRIPT}</head><p>"</p></html>`,
    );
  });

  it('prepends a head to a fragment without doctype', () => {
    expect(injectShim('<canvas></canvas>')).toBe(`<head>${SHIM_SCRIPT}</head><canvas></canvas>`);
  });
});

describe('stripMetaRefresh', () => {
  it.each([
    '<meta http-equiv="refresh" content="0;url=https://evil.test/?d=1">',
    "<META HTTP-EQUIV='Refresh' CONTENT='0'>",
    '<meta http-equiv=refresh content=0>',
    '<meta content="0;url=x>y" http-equiv="refresh">',
    '<meta http-equiv="&#114;efresh" content="0">',
    '<meta http-equiv="re&#x66;resh" content="0">',
    '<meta http-equiv="&Refresh;" content="0">',
    '<meta\nhttp-equiv = " refresh "\ncontent="0"/>',
    // A quote in an attribute name does not open a value, so this is a working refresh in Chromium.
    '<meta x" http-equiv=refresh content="0;url=https://evil.test/">',
    "<meta x' http-equiv=refresh content=0>",
    '<meta/http-equiv="refresh"/content=0>',
    '<meta http-equiv="refresh"content="0">',
  ])('drops %s', (tag) => {
    expect(stripMetaRefresh(`<head>${tag}<title>t</title></head>`)).toBe(
      '<head><title>t</title></head>',
    );
  });

  it('drops a refresh tag that only appears once another one is removed', () => {
    const nested = '<me<meta http-equiv=refresh>ta http-equiv=refresh content=0>';
    expect(stripMetaRefresh(nested)).toBe('');
    expect(stripMetaRefresh(`<p>${nested}</p>`)).toBe('<p></p>');
  });

  it('drops a refresh tag at the very end of the page', () => {
    expect(stripMetaRefresh('<p>x</p><meta x" http-equiv=refresh content="0;url=/y">')).toBe(
      '<p>x</p>',
    );
  });

  it('reads an out-of-range character reference as U+FFFD instead of throwing', () => {
    // String.fromCodePoint(99999999) throws; the page must still be served and its refresh still found.
    const html = '<meta http-equiv="&#99999999;" content="0"><meta http-equiv="&#x110000;refresh">';
    expect(stripMetaRefresh(html)).toBe(html);
    expect(decodeCharRefs('&#0;&#xD800;&#99999999;&#x72;')).toBe('\uFFFD\uFFFD\uFFFDr');
  });

  it('keeps other meta tags', () => {
    const html =
      '<meta charset="utf-8"><meta name="refresh" content="x"><meta http-equiv="content-type" content="text/html">';
    expect(stripMetaRefresh(html)).toBe(html);
  });
});

describe('stripMetaRefresh on a hostile file', () => {
  it.each([
    ['tags that never close', '<meta a='.repeat(6000)],
    ['tags inside one tag', `${'<meta a='.repeat(6000)}>`],
    [
      'refresh tags inside each other',
      `${'<me'.repeat(30_000)}<meta http-equiv=refresh>${'ta http-equiv=refresh>'.repeat(30_000)}`,
    ],
  ])('stays fast on %s and leaves no refresh', { timeout: 60_000 }, (_, html) => {
    let out = '';
    expect(
      elapsed(() => {
        out = stripMetaRefresh(`<meta http-equiv=refresh content=0>${html}`);
      }),
    ).toBeLessThan(SLOW_MS);
    expect(out).not.toMatch(/<meta[^>]*http-equiv=refresh/i);
  });
});

describe('prepareOutputHtml', () => {
  it('strips refresh and injects the shim in one go', () => {
    const out = prepareOutputHtml(
      '<!DOCTYPE html><html><head><meta http-equiv="refresh" content="0"></head></html>',
    );
    expect(out).toBe(`<!DOCTYPE html><html><head>${SHIM_SCRIPT}</head></html>`);
  });
});
