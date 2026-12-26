import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runStaticChecks } from '../checks/static.ts';
import { migratedTestDb } from '../jobs/test-helpers.ts';
import { importPrompts } from '../prompts/import.ts';
import { countedRun } from '../runs/counted.ts';
import { EXAMPLES_DIR, loadExamples, readExamples } from './load.ts';

let cleanup = () => {};
afterEach(() => cleanup());

function setup() {
  const test = migratedTestDb('artscii-examples-');
  cleanup = test.cleanup;
  importPrompts(test.db);
  return { db: test.db, dataDir: test.dataDir, maxOutputBytes: 2_000_000 };
}

describe('example pieces', () => {
  it.each(readExamples())('$file passes the static checks', ({ file }) => {
    const html = readFileSync(path.join(EXAMPLES_DIR, file), 'utf8');
    const results = runStaticChecks({ html, bytes: Buffer.byteLength(html), sizeLimitKb: 150 });
    expect(results.map((r) => [r.checkId, r.status])).toEqual(
      results.map((r) => [r.checkId, 'pass']),
    );
  });

  it('load as counted manual runs with an output each, once', () => {
    const options = setup();
    const examples = readExamples();
    expect(loadExamples(options)).toBe(examples.length);
    const outputs = options.db
      .prepare<[], { host_id: string; status: string }>(
        `SELECT t.host_id, r.status FROM output o JOIN run r ON r.id = o.run_id JOIN target t ON t.id = r.target_id WHERE ${countedRun('r')}`,
      )
      .all();
    expect(outputs).toEqual(examples.map(() => ({ host_id: 'manual', status: 'done' })));
    expect(loadExamples(options)).toBe(0);
  });

  it('store nothing when one of them is refused, so the next start can try again', () => {
    const options = setup();
    const dir = path.join(options.dataDir, 'broken-examples');
    cpSync(EXAMPLES_DIR, dir, { recursive: true });
    writeFileSync(path.join(dir, readExamples().at(-1)!.file), 'no HTML here');
    expect(() => loadExamples({ ...options, dir })).toThrow(/was not accepted/);
    expect(loadExamples(options)).toBe(readExamples().length);
  });
});
