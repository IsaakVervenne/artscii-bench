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
// A comment as the tokenizer ends it: `<!-->` and `<!--->` are complete, and `--!>` closes one too. A
// plain `<!--[\s\S]*?-->` would skip over a script that runs after `<!-->`.
export const COMMENT = String.raw`<!--(?:>|->|[\s\S]*?--!?>)`;
const LEADING_DOCTYPE = new RegExp(String.raw`^${BOM}?(?:\s|${COMMENT})*<!doctype\b[^>]*>`, 'i');
const SPACE_OR_COMMENT = new RegExp(String.raw`(?:\s|${COMMENT})*`, 'y');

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

function stripOnce(html: string): string {
  let out = '';
  let copied = 0;
  for (const m of html.matchAll(META_OPEN)) {
    if (m.index < copied) continue;
    const tag = readStartTag(html, m.index);
    if (!tag || !isRefreshMeta(tag)) continue;
    out += html.slice(copied, m.index);
    copied = tag.end;
  }
  return out + html.slice(copied);
}

/** Drops every `<meta http-equiv="refresh">`, which navigates the frame without any script. */
export function stripMetaRefresh(html: string): string {
  // Repeat until nothing changes: removing `<meta http-equiv=refresh>` from
  // `<me<meta http-equiv=refresh>ta http-equiv=refresh>` leaves a new refresh tag behind.
  for (let previous = ''; previous !== html;) {
    previous = html;
    html = stripOnce(html);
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
  const doctype = LEADING_DOCTYPE.exec(html);
  let insertAt = doctype ? doctype[0].length : html.startsWith(BOM) ? 1 : 0;

  for (let i = insertAt; ;) {
    i += stickyMatch(SPACE_OR_COMMENT, html, i)?.length ?? 0;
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
