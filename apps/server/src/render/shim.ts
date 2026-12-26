// Rewrites an output before the render listener serves it. Both steps are hurdles, not controls: the CSP
// and the iframe sandbox are what hold (ADR 0002).

// Removes WebRTC, which CSP connect-src does not cover. A fresh realm (an about:blank child frame) brings
// it back, so this only stops the obvious attempt. The script removes itself so pieces that walk the DOM
// do not see it.
export const SHIM_SCRIPT =
  '<script>(function(){' +
  "var n=['RTCPeerConnection','webkitRTCPeerConnection','RTCDataChannel','RTCSessionDescription','RTCIceCandidate'];" +
  'for(var i=0;i<n.length;i++){try{Object.defineProperty(window,n[i],{value:undefined,writable:false,configurable:false});}catch(e){}}' +
  'var s=document.currentScript;if(s&&s.parentNode)s.parentNode.removeChild(s);' +
  '})();</script>';

// Built from a char code: an escaped BOM in source is easy to lose to a tool that unescapes it.
const BOM = String.fromCharCode(0xfeff);
const DOCTYPE = /<!doctype\b[^>]*>/iy;
const SPACE = /\s*/y;
const COMMENT_END = /--!?>/g;

// Sticky pieces of the HTML tokenizer's start-tag states (WHATWG HTML 13.2.5). A regex over whole tags
// gets quotes wrong: the tokenizer treats a quote as a delimiter only right after `=`, so in
// `<meta x" http-equiv=refresh>` the quote is part of the name `x"` and the refresh still fires.
const TAG_NAME = /[A-Za-z][^\t\n\f\r />]*/y;
// Whitespace, and a `/` that is not part of `/>`, separate attributes.
const BETWEEN_ATTRIBUTES = /[\t\n\f\r /]*/y;
// The first character of a name may be `=`, `"`, `'` or `<`; after that `=` ends it.
const ATTRIBUTE_NAME = /[^\t\n\f\r />][^\t\n\f\r />=]*/y;
const EQUALS = /[\t\n\f\r ]*=[\t\n\f\r ]*/y;
const UNQUOTED_VALUE = /[^\t\n\f\r >]*/y;

export interface StartTag {
  name: string;
  /** Index just past the closing `>`. */
  end: number;
  attributes: Array<[name: string, value: string]>;
}

function stickyMatch(re: RegExp, html: string, at: number): string | null {
  re.lastIndex = at;
  return re.exec(html)?.[0] ?? null;
}

/**
 * How many characters a scan may read again before it gives up on a file. Real HTML needs a small part of this; without
 * a limit, a file full of tags that never close is read to its end once for each of them.
 */
export function rereadBudget(html: string): number {
  return 2_000_000 + 4 * html.length;
}

/**
 * Index just past the comment whose `<!--` is at `start`, or -1 when nothing closes it. It ends where the
 * tokenizer ends it: `<!-->` and `<!--->` are complete, and `--!>` closes one too. Looking for `-->` alone would
 * skip over a script that runs after `<!-->`.
 *
 * Keep this out of a larger pattern. There a comment can stretch past its end to make the rest match, which takes
 * exponential time on a row of comments and jumps over a script between two of them.
 */
export function commentEnd(html: string, start: number): number {
  const body = start + '<!--'.length;
  if (html.startsWith('>', body)) return body + 1;
  if (html.startsWith('->', body)) return body + 2;
  COMMENT_END.lastIndex = body;
  return COMMENT_END.test(html) ? COMMENT_END.lastIndex : -1;
}

function skipSpaceAndComments(html: string, at: number): number {
  for (let i = at; ;) {
    i += stickyMatch(SPACE, html, i)?.length ?? 0;
    const end = html.startsWith('<!--', i) ? commentEnd(html, i) : -1;
    if (end < 0) return i;
    i = end;
  }
}

/**
 * Reads the start tag whose `<` is at `start` the way a browser tokenizes it, or returns null when there is
 * no tag there or it runs to the end of the file (which the browser drops). The static checks read
 * tags with it too, so they and the shim agree on what a tag is.
 */
export function readStartTag(html: string, start: number): StartTag | null {
  if (html[start] !== '<') return null;
  const name = stickyMatch(TAG_NAME, html, start + 1);
  if (name === null) return null;
  const attributes: StartTag['attributes'] = [];
  let i = start + 1 + name.length;
  for (;;) {
    i += stickyMatch(BETWEEN_ATTRIBUTES, html, i)?.length ?? 0;
    if (i >= html.length) return null;
    if (html[i] === '>') return { name: name.toLowerCase(), end: i + 1, attributes };
    const attrName = stickyMatch(ATTRIBUTE_NAME, html, i) ?? '';
    i += attrName.length;
    let value = '';
    const equals = stickyMatch(EQUALS, html, i);
    if (equals !== null) {
      i += equals.length;
      const quote = html[i];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, i + 1);
        if (close < 0) return null;
        value = html.slice(i + 1, close);
        i = close + 1;
      } else {
        value = stickyMatch(UNQUOTED_VALUE, html, i) ?? '';
        i += value.length;
      }
    }
    attributes.push([attrName.toLowerCase(), value]);
  }
}

/**
 * A numeric reference as the tokenizer resolves it: 0, a surrogate or anything past U+10FFFF becomes U+FFFD.
 * String.fromCodePoint throws on the last, so `&#99999999;` in a model's output must not reach it.
 */
function codePoint(n: number): string {
  const valid = n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff);
  return String.fromCodePoint(valid ? n : 0xfffd);
}

export function decodeCharRefs(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => codePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);?/g, (_, dec: string) => codePoint(Number(dec)));
}

function isRefreshMeta(tag: StartTag): boolean {
  return tag.attributes.some(([name, raw]) => {
    if (name !== 'http-equiv') return false;
    const value = decodeCharRefs(raw).trim().toLowerCase();
    // A named reference we did not decode could still spell "refresh"; drop it rather than guess.
    return value === 'refresh' || value.includes('&');
  });
}

const META_OPEN = /<meta(?=[\t\n\f\r />])/gi;

/**
 * Drops every `<meta http-equiv="refresh">`, which navigates the frame without any script. A file that would take too
 * long, with thousands of unclosed or nested tags, loses all its `<meta>` tags instead.
 */
export function stripMetaRefresh(html: string): string {
  let budget = rereadBudget(html);
  // Repeat until nothing changes: removing `<meta http-equiv=refresh>` from
  // `<me<meta http-equiv=refresh>ta http-equiv=refresh>` leaves a new refresh tag behind.
  for (let previous = ''; previous !== html;) {
    previous = html;
    budget -= html.length;
    let out = '';
    let copied = 0;
    for (const m of html.matchAll(META_OPEN)) {
      if (m.index < copied) continue;
      if (budget < 0) return html.replace(META_OPEN, '<x-meta');
      const tag = readStartTag(html, m.index);
      budget -= (tag?.end ?? html.length) - m.index;
      if (!tag || !isRefreshMeta(tag)) continue;
      out += html.slice(copied, m.index);
      copied = tag.end;
    }
    html = out + html.slice(copied);
  }
  return html;
}

/**
 * Puts the shim right after the opening `<head>` tag, so `<!DOCTYPE html>` stays first and the page keeps
 * standards mode. When the first element after the doctype and `<html>` is not `<head>`, the parser
 * creates the head right there, so the shim goes there inside a `<head>` of its own, ahead of anything the
 * page runs (a script, or an `onerror` on an element).
 */
export function injectShim(html: string): string {
  let insertAt = html.startsWith(BOM) ? 1 : 0;
  const first = skipSpaceAndComments(html, insertAt);
  const doctype = stickyMatch(DOCTYPE, html, first);
  if (doctype !== null) insertAt = first + doctype.length;

  for (let i = insertAt; ;) {
    i = skipSpaceAndComments(html, i);
    const tag = readStartTag(html, i);
    if (tag?.name === 'html') {
      i = insertAt = tag.end;
      continue;
    }
    if (tag?.name === 'head') return html.slice(0, tag.end) + SHIM_SCRIPT + html.slice(tag.end);
    break;
  }
  return html.slice(0, insertAt) + '<head>' + SHIM_SCRIPT + '</head>' + html.slice(insertAt);
}

export function prepareOutputHtml(html: string): string {
  return injectShim(stripMetaRefresh(html));
}
