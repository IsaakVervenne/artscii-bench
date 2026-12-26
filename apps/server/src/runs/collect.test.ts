import { describe, expect, it } from 'vitest';
import { collectManualAnswer } from './collect.ts';

const DOC = '<!DOCTYPE html>\n<html><head><title>t</title></head><body>tulip</body></html>\n';

describe('collectManualAnswer', () => {
  it('takes exactly one fenced html block, byte for byte', () => {
    const answer = `Here is the piece:\n\n\`\`\`html\n${DOC}\`\`\`\n\nEnjoy.`;
    expect(collectManualAnswer(answer)).toEqual({
      ok: true,
      html: DOC,
      extraction: 'fenced',
      warnings: [],
    });
  });

  it('keeps CRLF line endings inside the block', () => {
    const crlf = DOC.replace(/\n/g, '\r\n');
    const result = collectManualAnswer(`\`\`\`html\r\n${crlf}\`\`\`\r\n`);
    expect(result).toMatchObject({ ok: true, html: crlf });
  });

  it('accepts tilde fences, longer fences and an upper-case language', () => {
    expect(collectManualAnswer(`~~~HTML\n${DOC}~~~`)).toMatchObject({ ok: true, html: DOC });
    // A shorter run of backticks inside a four-backtick fence does not close it.
    const inner = DOC.replace('tulip', '```not a fence```');
    expect(collectManualAnswer(`\`\`\`\`html\n${inner}\`\`\`\`\n`)).toMatchObject({
      ok: true,
      html: inner,
    });
  });

  it('takes a fence without a language when its content is an HTML document', () => {
    expect(collectManualAnswer(`\`\`\`\n${DOC}\`\`\`\n`)).toMatchObject({
      ok: true,
      extraction: 'fenced',
      html: DOC,
    });
  });

  it('takes the last of several html blocks, with a warning', () => {
    const second = DOC.replace('tulip', 'tulip v2');
    const answer = `First try:\n\`\`\`html\n${DOC}\`\`\`\nBetter:\n\`\`\`html\n${second}\`\`\`\n`;
    const result = collectManualAnswer(answer);
    expect(result).toMatchObject({ ok: true, html: second, extraction: 'fenced' });
    expect(result.ok && result.warnings).toEqual([
      'The answer has 2 html blocks; the last one was taken.',
    ]);
  });

  it('ignores code blocks in other languages next to the html block', () => {
    const answer = `\`\`\`bash\nnpx serve\n\`\`\`\n\`\`\`html\n${DOC}\`\`\`\n`;
    expect(collectManualAnswer(answer)).toMatchObject({ ok: true, html: DOC, warnings: [] });
  });

  it('takes a bare HTML document as it is, surrounding whitespace included', () => {
    const answer = `\n  ${DOC}\n`;
    expect(collectManualAnswer(answer)).toEqual({
      ok: true,
      html: answer,
      extraction: 'manual',
      warnings: [],
    });
    expect(collectManualAnswer('<!-- by a model --><html><body>x</body></html>')).toMatchObject({
      ok: true,
      extraction: 'manual',
    });
  });

  it('takes a bare document whose art has lines that look like fences', () => {
    for (const art of ['~~~~~~~~~~~~\n  ~~~   ~~~\n~~~~~~~~~~~~', '```\nnot markdown']) {
      const doc = `<!DOCTYPE html>\n<html><body><pre>\n${art}\n</pre></body></html>\n`;
      expect(collectManualAnswer(doc), art).toEqual({
        ok: true,
        html: doc,
        extraction: 'manual',
        warnings: [],
      });
    }
  });

  it('fails as truncated on an unclosed fence', () => {
    const answer = `\`\`\`html\n${DOC.slice(0, 40)}`;
    expect(collectManualAnswer(answer)).toMatchObject({ ok: false, error: 'truncated' });
  });

  it('fails as truncated when a complete block comes before an unclosed one', () => {
    const answer = `\`\`\`html\n${DOC}\`\`\`\nAnd improved:\n\`\`\`html\n<!DOCTYPE html><html>`;
    expect(collectManualAnswer(answer)).toMatchObject({ ok: false, error: 'truncated' });
  });

  it('fails as truncated when the html block or the bare document has no </html>', () => {
    const cut = DOC.replace('</html>', '');
    expect(collectManualAnswer(`\`\`\`html\n${cut}\`\`\`\n`)).toMatchObject({
      ok: false,
      error: 'truncated',
      detail: 'the html block has no </html>',
    });
    expect(collectManualAnswer(cut)).toMatchObject({ ok: false, error: 'truncated' });
  });

  it('fails as no-html on prose, on other code blocks and on HTML wrapped in prose', () => {
    for (const answer of [
      'I cannot do that.',
      '```js\nconsole.log(1)\n```',
      `Here is the file:\n${DOC}`,
    ]) {
      expect(collectManualAnswer(answer), answer).toMatchObject({ ok: false, error: 'no-html' });
    }
  });

  it('stays fast on an answer full of comment openers', () => {
    const start = performance.now();
    collectManualAnswer('<!--'.repeat(200_000));
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it('stays fast on a long fence line that cannot open a fence', { timeout: 60_000 }, () => {
    for (const mark of ['`', '~']) {
      const start = performance.now();
      collectManualAnswer(`${mark.repeat(100_000)}\u2028`);
      expect(performance.now() - start).toBeLessThan(5000);
    }
  });
});
