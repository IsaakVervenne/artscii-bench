// The static checks: `single-file`, `size` and `no-navigation`, run by the server on
// the stored HTML. They read the file the way a browser tokenizes it (tags through the shim's tag reader, so the
// two agree), never run it. `no-network` at run time catches what a script builds; these catch what the
// markup and CSS declare, and the navigation a script spells out.
//
// They run in the server's own process on text a piece controls, so every pattern here must stay linear on hostile
// input: no two neighbouring parts that match the same characters (`\s*` before `[^)]*?`), no unanchored run that
// must reach an end (`,+$`), and no search for a closing character that may not be there. The timed tests hold this.
import {
  checkDefinition,
  type CheckId,
  type CheckResultUpload,
  type CheckStatus,
} from '@artscii/shared/checks';
import {
  commentEnd,
  decodeCharRefs,
  readStartTag,
  rereadBudget,
  type StartTag,
} from '../render/shim.ts';

export interface StaticInput {
  html: string;
  bytes: number;
  sizeLimitKb: number;
}

/** One thing a check found, with where it is, so the user can look it up in the file. */
export interface Finding {
  line: number;
  what: string;
  /** A short piece of the file around it. Model output: shown as text, never as markup. */
  snippet: string;
}

/** Enough to act on; a file with a thousand references does not need a thousand rows. */
export const MAX_FINDINGS = 20;

/** Elements whose content is text up to their end tag, not markup (WHATWG HTML 13.1.2). */
const RAW_TEXT = new Set([
  'script',
  'style',
  'textarea',
  'title',
  'xmp',
  'iframe',
  'noembed',
  'noframes',
]);

/** Attributes that make the browser load (or navigate to) a URL. */
const URL_ATTRIBUTES = new Set([
  'src',
  'href',
  'xlink:href',
  'poster',
  'action',
  'formaction',
  'data',
  'background',
  'ping',
  'manifest',
  'codebase',
  'archive',
  'icon',
  'lowsrc',
  'dynsrc',
]);
const SRCSET_ATTRIBUTES = new Set(['srcset', 'imagesrcset']);

const NAMED_REFS: Record<string, string> = {
  amp: '&',
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>',
  colon: ':',
  sol: '/',
  period: '.',
  tab: '\t',
  newline: '\n',
};

function decodeAttribute(value: string): string {
  return decodeCharRefs(value).replace(
    /&([a-z]+);/gi,
    (all, name: string) => NAMED_REFS[name.toLowerCase()] ?? all,
  );
}

/**
 * Whether a URL loads nothing from anywhere: empty, a fragment, `data:`, `blob:`, a `javascript:` URL or
 * `about:blank`. Leading spaces and control characters, and tabs or newlines inside the scheme, are dropped
 * first, as the URL parser does, so `" da\nta:"` is still `data:`. Anything else, an odd entity included,
 * counts as a reference.
 */
export function isLocalUrl(raw: string): boolean {
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) <= 0x20) end--;
  let start = 0;
  while (start < end && raw.charCodeAt(start) <= 0x20) start++;
  const url = raw.slice(start, end).replace(/[\t\n\r]/g, '');
  if (url === '' || url.startsWith('#')) return true;
  return /^(?:data|blob|javascript):/i.test(url) || /^about:(?:blank|srcdoc)$/i.test(url);
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return starts;
}

function lineAt(starts: readonly number[], index: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= index) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function snippet(text: string, index: number, length: number): string {
  return text
    .slice(Math.max(0, index - 10), Math.min(text.length, index + Math.min(length, 70) + 10))
    .replace(/\s+/g, ' ')
    .trim();
}

/** A CSS escape (`\72` or `\r`) as the CSS tokenizer reads it; past U+10FFFF or a surrogate is U+FFFD. */
function decodeCssEscapes(css: string): string {
  return css.replace(
    /\\([0-9a-fA-F]{1,6})[\t\n\f\r ]?|\\([^\n\r\f0-9a-fA-F])/g,
    (_, hex: string | undefined, ch: string | undefined) => {
      if (ch !== undefined) return ch;
      const n = parseInt(hex!, 16);
      return String.fromCodePoint(
        n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? n : 0xfffd,
      );
    },
  );
}

/**
 * A CSS `url(...)` or `@import "..."`, with comments removed and escapes decoded first, so `u\72l(...)` counts.
 * Returns each URL and its offset; after an escape the offsets are approximate.
 */
export function cssUrls(css: string): Array<{ url: string; at: number }> {
  // Comments become spaces of the same length, so offsets still point into the original text.
  const uncommented = css.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, (c) => ' '.repeat(c.length));
  const text = uncommented.includes('\\') ? decodeCssEscapes(uncommented) : uncommented;
  const found: Array<{ url: string; at: number }> = [];
  // Up to the last `)`, so that every `url(` and `image-set(` in it is closed and none is searched for in vain.
  const closed = text.slice(0, text.lastIndexOf(')') + 1);
  for (const m of closed.matchAll(/url\(\s*(?:"([^"]*)"\s*\)|'([^']*)'\s*\)|([^)]*)\))/gi)) {
    found.push({ url: m[1] ?? m[2] ?? m[3]!.trimEnd(), at: m.index });
  }
  for (const m of text.matchAll(/@import\s+(?:"([^"]*)"|'([^']*)')/gi)) {
    found.push({ url: m[1] ?? m[2] ?? '', at: m.index });
  }
  for (const m of closed.matchAll(/image-set\(([^)]*)\)/gi)) {
    for (const s of m[1]!.matchAll(/"([^"]*)"|'([^']*)'/g)) {
      found.push({ url: s[1] ?? s[2] ?? '', at: m.index });
    }
  }
  return found;
}

/**
 * The URLs of a `srcset`, split the way the HTML spec parses it: a URL runs to the next whitespace, so a `data:`
 * URL keeps its comma; a candidate's descriptors run to the next comma outside parentheses.
 */
export function srcsetUrls(srcset: string): string[] {
  const urls: string[] = [];
  let i = 0;
  const space = /[\t\n\f\r ]/;
  while (i < srcset.length) {
    while (i < srcset.length && (space.test(srcset[i]!) || srcset[i] === ',')) i++;
    if (i >= srcset.length) break;
    let end = i;
    while (end < srcset.length && !space.test(srcset[end]!)) end++;
    let url = srcset.slice(i, end);
    i = end;
    if (url.endsWith(',')) {
      let last = url.length;
      while (url[last - 1] === ',') last--;
      url = url.slice(0, last);
    } else {
      let depth = 0;
      while (i < srcset.length && (depth > 0 || srcset[i] !== ',')) {
        if (srcset[i] === '(') depth++;
        else if (srcset[i] === ')') depth = Math.max(0, depth - 1);
        i++;
      }
    }
    if (url) urls.push(url);
  }
  return urls;
}

/** Plan section 7's navigation patterns in script text and event handler attributes. */
const SCRIPT_NAVIGATION: Array<{ what: string; pattern: RegExp }> = [
  {
    what: 'location assignment',
    // `location = ...`, `location.href = ...`, `window.location.pathname = ...`; not `==`, and not `.hash`,
    // which stays in the document.
    pattern:
      /\blocation\s*(?:\.\s*(?:href|pathname|search|host|hostname|protocol|port)\s*)?=(?![=>])/g,
  },
  {
    what: 'location.assign, replace or reload',
    pattern: /\blocation\s*\.\s*(?:assign|replace|reload)\s*\(/g,
  },
  {
    what: 'location assignment',
    pattern: /\blocation\s*\[\s*['"`]href['"`]\s*\]\s*=(?!=)/g,
  },
  { what: 'window.open', pattern: /\b(?:window|self|top|parent|globalThis)\s*\.\s*open\s*\(/g },
];

const HINT_RELS = new Set(['dns-prefetch', 'preconnect', 'prefetch', 'prerender']);

interface Collected {
  references: Finding[];
  referenceCount: number;
  navigation: Finding[];
  navigationCount: number;
  /** Characters that may still be read a second time; below zero the scan stops. */
  rereads: number;
}

function collect(html: string, depth: number, into: Collected, lines: number[], base = 0): void {
  const addReference = (at: number, what: string, length: number): void => {
    into.referenceCount += 1;
    if (into.references.length < MAX_FINDINGS) {
      into.references.push({
        line: lineAt(lines, base + at),
        what,
        snippet: snippet(html, at, length),
      });
    }
  };
  const addNavigation = (at: number, what: string, length: number): void => {
    into.navigationCount += 1;
    if (into.navigation.length < MAX_FINDINGS) {
      into.navigation.push({
        line: lineAt(lines, base + at),
        what,
        snippet: snippet(html, at, length),
      });
    }
  };
  /**
   * Counts text that is read again later. When a file needs more of that than any real piece, both checks report it
   * and the scan stops: it stays bounded, and what it did not read never counts as clean.
   */
  const mayReread = (at: number, length: number): boolean => {
    into.rereads -= length;
    if (into.rereads >= 0) return true;
    addReference(at, 'markup too tangled to check', 0);
    addNavigation(at, 'markup too tangled to check', 0);
    return false;
  };
  const scanCss = (css: string, at: number, where: string): void => {
    for (const { url, at: offset } of cssUrls(css)) {
      if (!isLocalUrl(decodeAttribute(url)))
        addReference(at + offset, `${where} url()`, url.length);
    }
  };
  const scanScript = (code: string, at: number, where: string): void => {
    for (const { what, pattern } of SCRIPT_NAVIGATION) {
      for (const m of code.matchAll(pattern)) {
        addNavigation(at + m.index, `${what} in ${where}`, m[0].length);
      }
    }
  };
  const scanTag = (tag: StartTag, at: number): void => {
    const attr = (name: string) => tag.attributes.find(([n]) => n === name)?.[1];
    for (const [name, raw] of tag.attributes) {
      const value = decodeAttribute(raw);
      if (URL_ATTRIBUTES.has(name) && !isLocalUrl(value)) {
        // An <a href> loads nothing until clicked, but the rule counts every href that points away.
        addReference(at, `<${tag.name} ${name}>`, raw.length + name.length + tag.name.length);
      } else if (SRCSET_ATTRIBUTES.has(name)) {
        for (const url of srcsetUrls(value)) {
          if (!isLocalUrl(url)) addReference(at, `<${tag.name} ${name}>`, raw.length);
        }
      } else if (name === 'style') {
        scanCss(value, at, `<${tag.name} style>`);
      } else if (name.startsWith('on')) {
        scanScript(value, at, `<${tag.name} ${name}>`);
      } else if (name === 'srcdoc' && depth < 3) {
        // A srcdoc frame is a document of its own; what it references loads just the same.
        collect(value, depth + 1, into, lines, base + at);
      } else if (!URL_ATTRIBUTES.has(name) && (/url\(/i.test(value) || value.includes('\\'))) {
        // SVG presentation attributes (fill, filter, mask, clip-path, marker-*) take url() as CSS does.
        scanCss(value, at, `<${tag.name} ${name}>`);
      }
      if (URL_ATTRIBUTES.has(name) && /^\s*javascript:/i.test(value)) {
        scanScript(value, at, `<${tag.name} ${name}>`);
      }
    }
    if (tag.name === 'meta') {
      const equiv = decodeAttribute(attr('http-equiv') ?? '')
        .trim()
        .toLowerCase();
      if (equiv === 'refresh') addNavigation(at, '<meta http-equiv="refresh">', tag.end - at);
    }
    if (tag.name === 'link') {
      const rels = decodeAttribute(attr('rel') ?? '')
        .toLowerCase()
        .split(/\s+/);
      for (const rel of rels) {
        if (HINT_RELS.has(rel)) addNavigation(at, `<link rel="${rel}">`, tag.end - at);
      }
    }
  };

  // Inside <svg> or <math> no element is raw text: `<svg><style><img src=...>` makes an HTML <img> that loads.
  // Only the nesting is tracked (not the HTML integration points or breakout tags), so in doubt the content
  // is read as markup too: a false finding at worst, never a missed one.
  let foreign = 0;
  let i = 0;
  while (i < html.length && into.rereads >= 0) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    if (html.startsWith('<!--', lt)) {
      i = commentEnd(html, lt);
      // An unterminated comment runs to the end of the file.
      if (i < 0) break;
      continue;
    }
    const next = html[lt + 1];
    if (next === '/' && /^<\/(?:svg|math)[\t\n\f\r />]/i.test(html.slice(lt, lt + 7))) {
      foreign = Math.max(0, foreign - 1);
    }
    if (next === '!' || next === '?' || next === '/') {
      const gt = html.indexOf('>', lt);
      if (gt < 0) break;
      i = gt + 1;
      continue;
    }
    const tag = readStartTag(html, lt);
    if (!tag) {
      // A tag that never closes was read to the end of the file.
      if (/[a-z]/i.test(next ?? '') && !mayReread(lt, html.length - lt)) break;
      i = lt + 1;
      continue;
    }
    scanTag(tag, lt);
    i = tag.end;
    if ((tag.name === 'svg' || tag.name === 'math') && html[tag.end - 2] !== '/') foreign += 1;
    if (RAW_TEXT.has(tag.name)) {
      const close = new RegExp(`</${tag.name}(?=[\\t\\n\\f\\r />])`, 'gi');
      close.lastIndex = i;
      const end = close.exec(html);
      const contentEnd = end ? end.index : html.length;
      // Read as text here and as markup by the next rounds.
      if (foreign > 0 && !mayReread(lt, contentEnd - i)) break;
      const content = html.slice(i, contentEnd);
      if (tag.name === 'style') scanCss(content, i, '<style>');
      if (tag.name === 'script') scanScript(content, i, '<script>');
      if (foreign === 0) i = contentEnd;
    }
  }
}

function result(
  id: CheckId,
  status: CheckStatus,
  value: number | null,
  details: Record<string, unknown>,
): CheckResultUpload {
  return { checkId: id, checkerVersion: checkDefinition(id)!.version, status, value, details };
}

/** Runs the three static checks on one file. Pure: no file, database or clock. */
export function runStaticChecks(input: StaticInput): CheckResultUpload[] {
  const found: Collected = {
    references: [],
    referenceCount: 0,
    navigation: [],
    navigationCount: 0,
    rereads: rereadBudget(input.html),
  };
  collect(input.html, 0, found, lineStarts(input.html));

  const limitBytes = input.sizeLimitKb * 1024;
  const kib = Math.round((input.bytes / 1024) * 10) / 10;
  return [
    result('single-file', found.referenceCount > 0 ? 'fail' : 'pass', found.referenceCount, {
      references: found.references,
    }),
    result('size', input.bytes > limitBytes ? 'fail' : 'pass', kib, {
      bytes: input.bytes,
      limitKb: input.sizeLimitKb,
      limitBytes,
    }),
    result('no-navigation', found.navigationCount > 0 ? 'warn' : 'pass', found.navigationCount, {
      findings: found.navigation,
      note: 'A textual scan: a pattern inside a comment or a string counts too.',
    }),
  ];
}
