import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { CheckId, CheckResultUpload } from '@artscii/shared/checks';
import {
  cssUrls,
  isLocalUrl,
  MAX_FINDINGS,
  runStaticChecks,
  srcsetUrls,
  type Finding,
} from './static.ts';

const fixture = (id: string, name: string) =>
  readFileSync(new URL(`./fixtures/${id}/${name}.html`, import.meta.url), 'utf8');

function check(html: string, sizeLimitKb = 150): Record<CheckId, CheckResultUpload> {
  const results = runStaticChecks({ html, bytes: Buffer.byteLength(html), sizeLimitKb });
  return Object.fromEntries(results.map((r) => [r.checkId, r])) as Record<
    CheckId,
    CheckResultUpload
  >;
}

const whats = (r: CheckResultUpload, key: string) =>
  (r.details[key] as Finding[]).map((f) => f.what).sort();

describe('static checks on their fixtures', () => {
  it('single-file passes a file that only uses data:, fragments and comments', () => {
    const r = check(fixture('single-file', 'pass'))['single-file'];
    expect(r).toMatchObject({ status: 'pass', value: 0, checkerVersion: 2 });
  });

  it('single-file fails every kind of outside reference, entities and srcdoc included', () => {
    const r = check(fixture('single-file', 'fail'))['single-file'];
    expect(r.status).toBe('fail');
    expect(whats(r, 'references')).toEqual([
      '<div style> url()',
      '<img src>',
      '<img srcset>',
      '<link href>',
      '<script src>',
      '<style> url()',
      '<style> url()',
      '<video poster>',
    ]);
    expect(r.value).toBe(8);
    const script = (r.details.references as Finding[]).find((f) => f.what === '<script src>')!;
    expect(script.line).toBe(3);
    expect(script.snippet).toContain('cdn.example/three.min.js');
  });

  it('size passes under the limit and fails over it, in KiB', () => {
    const html = fixture('size', 'pass');
    expect(check(html).size).toMatchObject({ status: 'pass', details: { limitKb: 150 } });
    const big = html + ' '.repeat(2048);
    const r = check(big, 2).size;
    expect(r.status).toBe('fail');
    expect(r.value).toBeCloseTo(Buffer.byteLength(big) / 1024, 1);
    // Exactly at the limit is still within it.
    expect(
      runStaticChecks({ html: '', bytes: 2048, sizeLimitKb: 2 }).find((x) => x.checkId === 'size')!
        .status,
    ).toBe('pass');
  });

  it('no-navigation passes reads of location and fragment changes', () => {
    expect(check(fixture('no-navigation', 'pass'))['no-navigation']).toMatchObject({
      status: 'pass',
      value: 0,
    });
  });

  it('no-navigation warns on assignments, window.open, meta refresh and resource hints', () => {
    const r = check(fixture('no-navigation', 'warn'))['no-navigation'];
    expect(r.status).toBe('warn');
    expect(whats(r, 'findings')).toEqual([
      '<link rel="preconnect">',
      '<meta http-equiv="refresh">',
      'location assignment in <script>',
      'location.assign, replace or reload in <script>',
      'window.open in <body onclick>',
    ]);
  });
});

describe('static check details', () => {
  it('treats data:, blob:, fragments and about:blank as local, after the URL parser trims', () => {
    for (const url of [
      '',
      '#a',
      'data:,',
      ' DATA:x',
      'da\nta:x',
      'blob:x',
      'javascript:void 0',
      'about:blank',
    ]) {
      expect(isLocalUrl(url), url).toBe(true);
    }
    for (const url of ['https://x', '//x', 'img.png', '/a', 'about:config']) {
      expect(isLocalUrl(url), url).toBe(false);
    }
  });

  it('finds CSS urls, imports and image-set candidates but not commented ones', () => {
    const urls = cssUrls(
      `/* url(a.png) */ b { background: url( "b.png" ) } @import 'c.css'; i { x: image-set("d.png" 1x) }`,
    ).map((u) => u.url);
    expect(urls.sort()).toEqual(['b.png', 'c.css', 'd.png']);
  });

  it('reads quoted, bare and unclosed url() values', () => {
    const urls = (css: string) => cssUrls(css).map((u) => u.url);
    expect(urls('url( a b  ) url("a)b" ) url( ) url("a" b)')).toEqual(['a b', 'a)b', '', '"a" b']);
    expect(urls(`url(a) url('b`)).toEqual(['a']);
    expect(urls('url(url(a)')).toEqual(['url(a']);
  });

  it('reads srcset candidates the way the HTML spec does, data: commas included', () => {
    expect(srcsetUrls('data:image/gif;base64,R0lG= 1x, https://a.example/b.png 2x')).toEqual([
      'data:image/gif;base64,R0lG=',
      'https://a.example/b.png',
    ]);
    expect(srcsetUrls('a.png, b.png 2x ,  c.png (x, y) 3x,d.png')).toEqual([
      'a.png',
      'b.png',
      'c.png',
      'd.png',
    ]);
  });

  it('ignores tags inside comments and script text', () => {
    const html =
      '<!-- <script src="https://a.example/x.js"></script> -->' +
      '<script>const s = "<img src=https://b.example/y.png>";</script>';
    expect(check(html)['single-file'].status).toBe('pass');
  });

  it('reads markup inside <svg> raw-text elements, which the browser parses as elements', () => {
    // An <img> in SVG content breaks out into an HTML <img> that loads, though it sits in a <style>.
    for (const html of [
      '<svg><style><img src="https://a.example/x.png"></style></svg>',
      '<svg><title><img src=https://a.example/x.png></title></svg>',
      '<math><style><img src=https://a.example/x.png></style></math>',
    ]) {
      expect(check(html)['single-file'].status, html).toBe('fail');
    }
    // After </svg> a <style> is raw text again; a self-closed <svg/> opens nothing.
    expect(check('<svg></svg><style>.a{}</style><p>x</p>')['single-file'].status).toBe('pass');
    expect(
      check('<svg/><style><img src=https://a.example/x.png></style>')['single-file'].status,
    ).toBe('pass');
  });

  it('finds url() in SVG presentation attributes and behind CSS escapes', () => {
    expect(check('<rect fill="url(#g)" filter="url(#f)"/>')['single-file'].status).toBe('pass');
    expect(check('<rect filter="url(https://a.example/f.svg#f)"/>')['single-file'].status).toBe(
      'fail',
    );
    expect(cssUrls('a { background: u\\72l(https://a.example/x.png) }').map((u) => u.url)).toEqual([
      'https://a.example/x.png',
    ]);
    expect(check('<div style="background:\\75 rl(//a.example/x.png)">')['single-file'].status).toBe(
      'fail',
    );
    // A data: image is local, whatever its own text says.
    expect(
      check(`<img src="data:image/svg+xml,<svg><image href='url(https://a.example)'/></svg>">`)[
        'single-file'
      ].status,
    ).toBe('pass');
  });

  it('survives a character reference past U+10FFFF', () => {
    const r = check('<img alt="&#99999999;" src="&#x110000;.png">')['single-file'];
    expect(r).toMatchObject({ status: 'fail', value: 1 });
  });

  it('lists at most MAX_FINDINGS references but counts them all', () => {
    const html = Array.from(
      { length: 30 },
      (_, i) => `<img src="https://x.example/${i}.png">`,
    ).join('');
    const r = check(html)['single-file'];
    expect(r.value).toBe(30);
    expect(r.details.references).toHaveLength(MAX_FINDINGS);
  });
});

describe('static checks on a hostile file', () => {
  /** Far above what these inputs take (under 0.5 s) and far below what a slow pattern took (about 10 s or more). */
  const SLOW_MS = 5000;

  it.each([
    ['spaces in url(', `<style>url(${' '.repeat(4000)}</style>`],
    ['url( without an end', `<style>${'url('.repeat(60_000)}</style>`],
    ['image-set( without an end', `<style>${'image-set('.repeat(35_000)}</style>`],
    ['spaces inside a URL', `<a href="#x${' '.repeat(120_000)}x">`],
    ['commas inside a srcset', `<img srcset="#x${','.repeat(120_000)}x,">`],
    ['spaces after location', `<script>location${' '.repeat(120_000)}x</script>`],
    ['a row of comments', '<!--a-->'.repeat(100_000)],
  ])('stays fast on %s and finds nothing', { timeout: 60_000 }, (_, html) => {
    const start = performance.now();
    const r = check(html, 10_000);
    expect(performance.now() - start).toBeLessThan(SLOW_MS);
    expect([r['single-file'].status, r['no-navigation'].status]).toEqual(['pass', 'pass']);
  });

  it.each([
    ['tags that never close', '<a b='.repeat(8000)],
    ['raw text nested in <svg>', `<svg>${'<style>'.repeat(50_000)}`],
  ])('gives up on %s instead of passing it', { timeout: 60_000 }, (_, html) => {
    const start = performance.now();
    const r = check(html, 10_000);
    expect(performance.now() - start).toBeLessThan(SLOW_MS);
    expect(r['single-file']).toMatchObject({ status: 'fail', value: 1 });
    expect(whats(r['single-file'], 'references')).toEqual(['markup too tangled to check']);
    expect(r['no-navigation'].status).toBe('warn');
  });
});
