import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { REDACTED, stripSource } from './strip.ts';

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

/** Names a stripped source must not hold, whatever their case. */
const NAMES = [
  'claude',
  'anthropic',
  'opus 5',
  'sonnet 5',
  'haiku-5',
  'gemini',
  'gpt',
  'chatgpt',
  'openai',
  'deepseek',
  'llama',
  'qwen',
  'grok',
  'mistral',
  'xai',
  'antigravity',
  't3 code',
];

function namesLeft(text: string): string[] {
  const lower = text.toLowerCase();
  return NAMES.filter((n) => new RegExp(`(?<![a-z0-9_])${n}`, 'i').test(lower));
}

describe('the judge stripper', () => {
  it('removes comments, meta tags and the model in a signed head', () => {
    const { text, comments, metas } = stripSource(fixture('signed-comment.html'));
    expect(comments).toBe(3);
    expect(metas).toBe(4);
    expect(text).not.toMatch(/<!--|-->/);
    expect(text).not.toMatch(/<meta/i);
    expect(namesLeft(text)).toEqual([]);
    // What draws the piece stays, so the judge can still read how it is made.
    expect(text).toContain("ctx.fillText('*', 10, 10);");
    expect(text).toContain('<title>Tulip bloom</title>');
  });

  it('redacts model and provider names in titles, scripts and strings', () => {
    const { text, names } = stripSource(fixture('signed-script.html'));
    expect(namesLeft(text)).toEqual([]);
    expect(names).toBeGreaterThanOrEqual(15);
    expect(text).toContain(`<title>Tulips by ${REDACTED}</title>`);
    expect(text).toContain(`const author = "${REDACTED}";`);
    expect(text).toContain(`ctx.fillText('made by ${REDACTED} and ${REDACTED}', 10, 20);`);
    // A model id is one name: claude-opus-5-5 does not leave "-opus-5-5" behind.
    expect(stripSource('by claude-opus-5-5.').text).toBe(`by ${REDACTED}.`);
    // A sentence keeps its words: the space ends the name.
    expect(stripSource('Claude made this').text).toBe(`${REDACTED} made this`);
    // A version and variant with spaces go with the name; an everyday word after it stays.
    expect(stripSource('by Gemini 4 Neon.').text).toBe(`by ${REDACTED}.`);
    expect(stripSource('Gemini 2.5 Pro wrote it').text).toBe(`${REDACTED} wrote it`);
    expect(stripSource('Gemini neon lights').text).toBe(`${REDACTED} neon lights`);
  });

  it('leaves everyday words and longer identifiers alone', () => {
    const html = fixture('unsigned.html');
    const { text, names, comments, metas } = stripSource(html);
    expect({ names, comments, metas }).toEqual({ names: 0, comments: 0, metas: 0 });
    expect(text).toBe(html);
  });

  it('cannot be made to backtrack for long on a name followed by a run of letters', () => {
    const hostile = `claude${'a1'.repeat(20_000)}_`;
    const started = Date.now();
    stripSource(hostile);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('stays fast on unclosed meta tags and on a long number in a name', { timeout: 60_000 }, () => {
    for (const hostile of ['<meta '.repeat(45_000), `phi-${'1'.repeat(70_000)}__`]) {
      const started = Date.now();
      expect(stripSource(hostile).text).toBe(hostile);
      expect(Date.now() - started).toBeLessThan(5000);
    }
    expect(stripSource('phi-4, phi-35b and phi-3-mini').text).toBe(
      `${REDACTED}, ${REDACTED} and ${REDACTED}`,
    );
  });
});
