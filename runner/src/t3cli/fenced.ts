// The manual collection rules: a pasted or uploaded answer is either a reply with fenced
// code blocks or a bare HTML document. The server uses them for manual runs and follow-ups; the T3 runner for a
// one-shot reply and the fenced fallback of an agentic one, which is why they live in the runner package.
import type { CollectionFailure } from '@artscii/shared/runs';

export type Collected =
  | { ok: true; html: string; extraction: 'fenced' | 'manual'; warnings: string[] }
  | { ok: false; error: CollectionFailure; detail: string };

interface Fence {
  /** The opening run of backticks or tildes, for messages. */
  marker: string;
  /** The first word of the info string, lowercased: `html`, `js`, or empty. */
  lang: string;
  /** The text between the opening and the closing fence line, exactly as in the answer. */
  content: string;
  closed: boolean;
}

// CommonMark: up to three spaces, then at least three backticks or tildes. A backtick fence's info string
// may not contain a backtick. The lookaheads keep the run whole: `.` stops at a U+2028, and retrying the line with every
// shorter run would take quadratic time.
const OPENING = /^ {0,3}(`{3,}(?!`)|~{3,}(?!~))(.*)$/;

/** Splits into lines and keeps where each starts, so block contents can be sliced out byte for byte. */
function lines(text: string): Array<{ text: string; start: number; end: number }> {
  const out: Array<{ text: string; start: number; end: number }> = [];
  const re = /\r\n|\n|\r/g;
  let start = 0;
  for (const m of text.matchAll(re)) {
    out.push({ text: text.slice(start, m.index), start, end: m.index + m[0].length });
    start = m.index + m[0].length;
  }
  if (start < text.length) out.push({ text: text.slice(start), start, end: text.length });
  return out;
}

function findFences(text: string): Fence[] {
  const all = lines(text);
  const fences: Fence[] = [];
  for (let i = 0; i < all.length; i++) {
    const open = OPENING.exec(all[i]!.text);
    if (!open) continue;
    const marker = open[1]!;
    const info = open[2]!.trim();
    if (marker[0] === '`' && info.includes('`')) continue;
    const lang = (info.split(/\s+/)[0] ?? '').toLowerCase();
    // The closing fence uses the same character, at least as long, and nothing but spaces after it.
    const closing = new RegExp(
      `^ {0,3}${marker[0] === '`' ? '`' : '~'}{${marker.length},}[ \\t]*$`,
    );
    const contentStart = all[i]!.end;
    let j = i + 1;
    while (j < all.length && !closing.test(all[j]!.text)) j++;
    const closed = j < all.length;
    const contentEnd = closed ? all[j]!.start : text.length;
    fences.push({ marker, lang, content: text.slice(contentStart, contentEnd), closed });
    i = j;
  }
  return fences;
}

// Leading comments are skipped; a comment body may not run past its first `-->`, which keeps the pattern
// linear on an answer full of `<!--`.
// Built from a char code, as in render/shim.ts: an escaped BOM in source is easy to lose to a tool.
const BOM = String.fromCharCode(0xfeff);
const DOCUMENT_START = new RegExp(
  String.raw`^${BOM}?\s*(?:<!--(?:(?!-->)[\s\S])*-->\s*)*<(?:!doctype\s+html\b|html\b)`,
  'i',
);
const DOCUMENT_END = /<\/html\s*>/i;

function looksLikeDocument(text: string): boolean {
  return DOCUMENT_START.test(text);
}

/**
 * Applies the manual collection rules to one answer:
 * - the whole answer is an HTML document: taken as it is (`manual`), or `truncated` without `</html>`;
 * - exactly one fenced `html` block: taken (`fenced`);
 * - several: the last one, with a warning;
 * - an unclosed fence, or HTML without `</html>`: `truncated`;
 * - anything else: `no-html`.
 * A fence without a language counts as an html block when its content is an HTML document: models often
 * leave the language out.
 */
export function collectManualAnswer(answer: string): Collected {
  // A bare document first: ASCII art often has lines that read as fences (a row of `~~~` waves, ``` in a
  // template literal), and a Markdown reply never starts with <!DOCTYPE html> or <html>.
  if (looksLikeDocument(answer)) {
    if (!DOCUMENT_END.test(answer)) {
      return { ok: false, error: 'truncated', detail: 'the HTML document has no </html>' };
    }
    return { ok: true, html: answer, extraction: 'manual', warnings: [] };
  }

  const fences = findFences(answer);
  const unclosed = fences.find((f) => !f.closed);
  if (unclosed) {
    return {
      ok: false,
      error: 'truncated',
      detail: `a ${unclosed.marker}${unclosed.lang} fence is opened but never closed`,
    };
  }

  const htmlBlocks = fences.filter(
    (f) => f.lang === 'html' || (f.lang === '' && looksLikeDocument(f.content)),
  );
  if (htmlBlocks.length > 0) {
    const html = htmlBlocks[htmlBlocks.length - 1]!.content;
    if (!DOCUMENT_END.test(html)) {
      return { ok: false, error: 'truncated', detail: 'the html block has no </html>' };
    }
    const warnings =
      htmlBlocks.length > 1
        ? [`The answer has ${htmlBlocks.length} html blocks; the last one was taken.`]
        : [];
    return { ok: true, html, extraction: 'fenced', warnings };
  }

  return {
    ok: false,
    error: 'no-html',
    detail:
      fences.length > 0
        ? `the answer has ${fences.length} code block(s), none of them html`
        : 'the answer is neither an HTML document nor a reply with a code block',
  };
}
