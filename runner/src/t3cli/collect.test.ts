import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { testFenced } from '../../test/harness.ts';
import { collectAgentic, snapshotFolder } from './collect.ts';

const DOC = '<!DOCTYPE html>\n<html><body>tulip</body></html>\n';

describe('agentic collection rules', () => {
  let dir: string;
  let folder: string;
  const write = (rel: string, text: string) => {
    const file = path.join(folder, ...rel.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const collect = (lastReply = '', before: Record<string, string> = {}) =>
    collectAgentic({ folder, before, lastReply, reportedModel: 'm', fenced: testFenced });

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'artscii-collect-'));
    folder = path.join(dir, 'run');
    mkdirSync(folder);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('takes index.html in the run folder', () => {
    write('index.html', DOC);
    const { result, keep } = collect();
    expect(result).toEqual({
      ok: true,
      html: DOC,
      extraction: 'file',
      warnings: [],
      reportedModel: 'm',
    });
    expect(keep).toEqual(['index.html']);
  });

  it('takes index.html and warns when other html files sit next to it', () => {
    write('index.html', DOC);
    write('draft.html', DOC);
    const { result } = collect();
    expect(result).toMatchObject({ ok: true, extraction: 'file' });
    expect(result.ok && result.warnings[0]).toMatch(/draft\.html/);
  });

  it('takes exactly one other html file as file-renamed, with a warning', () => {
    write('tulip.html', DOC);
    const { result } = collect();
    expect(result).toMatchObject({ ok: true, extraction: 'file-renamed' });
    expect(result.ok && result.warnings[0]).toMatch(/tulip\.html instead of index\.html/);
  });

  it('fails single-file when the html comes with scripts or styles, and keeps them as evidence', () => {
    write('index.html', DOC);
    write('app.js', 'console.log(1)');
    write('css/style.css', 'body{}');
    const { result, keep } = collect();
    expect(result).toMatchObject({ ok: false, error: 'single-file' });
    expect(keep.sort()).toEqual(['app.js', 'css/style.css', 'index.html']);
  });

  it('fails single-file for several html files without an index.html', () => {
    write('a.html', DOC);
    write('b.html', DOC);
    expect(collect().result).toMatchObject({ ok: false, error: 'single-file' });
  });

  it('fails truncated for a file without </html>', () => {
    write('index.html', '<!DOCTYPE html><html><body>cut');
    expect(collect().result).toMatchObject({ ok: false, error: 'truncated' });
  });

  it('fails misplaced-file when the reply names an existing html file outside the run folder', () => {
    const outside = path.join(dir, 'elsewhere', 'index.html');
    mkdirSync(path.dirname(outside));
    writeFileSync(outside, DOC);
    const { result } = collect(`I wrote the file to ${outside} for you.`);
    expect(result).toMatchObject({ ok: false, error: 'misplaced-file' });
    expect(!result.ok && result.detail).toContain(outside);
  });

  it('ignores a named path that does not exist and falls back to the fenced block', () => {
    const { result } = collect(`See C:\\nowhere\\x.html\n\`\`\`html\n${DOC}\`\`\``);
    expect(result).toMatchObject({ ok: true, extraction: 'fenced-fallback', html: DOC });
    expect(result.ok && result.warnings[0]).toMatch(/wrote no file/);
  });

  it('fails no-html when there is neither a file nor a block', () => {
    expect(collect('Done!').result).toMatchObject({ ok: false, error: 'no-html' });
  });

  it('fails truncated for an unclosed fence in the reply', () => {
    expect(collect('```html\n<!DOCTYPE html><html>').result).toMatchObject({
      ok: false,
      error: 'truncated',
    });
  });

  it('counts only files new or changed since the turn was sent', () => {
    write('index.html', DOC);
    const before = snapshotFolder(folder);
    expect(collect('nothing new', before).result).toMatchObject({ ok: false, error: 'no-html' });
    write('index.html', DOC.replace('tulip', 'pink tulip'));
    expect(collect('', before).result).toMatchObject({ ok: true, extraction: 'file' });
  });

  it('skips hidden tool folders such as .claude', () => {
    write('.claude/settings.json', '{}');
    write('index.html', DOC);
    expect(Object.keys(snapshotFolder(folder))).toEqual(['index.html']);
    expect(collect().result).toMatchObject({ ok: true });
  });
});
