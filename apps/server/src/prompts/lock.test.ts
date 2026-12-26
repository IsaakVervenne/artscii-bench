import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  COMPOSE_COMBINATIONS,
  SOLID_BACKING_COMBINATIONS,
  type LockFile,
} from '@artscii/shared/prompts';
import {
  LOCK_FILE,
  PROMPTS_DIR,
  listVersionFiles,
  readLock,
  serialiseLock,
  writeLock,
} from './files.ts';
import { ADD_A_NEW_VERSION, releaseVersion, verifyLock } from './lock.ts';
import { copyPrompts, editFile, readText } from './test-helpers.ts';

// This block is the guard behind "never edit a released prompt" (ADR 0003): it runs against the real prompts/.
describe('prompts/lock.json in the repo', () => {
  it('follows the lock format, and every released file and composed text matches its hash', () => {
    const lock = readLock(); // throws when the format is wrong (condition 5)
    const { problems } = verifyLock(lock);
    expect(problems, problems.join('\n')).toEqual([]);
  });

  it('is written sorted, two-space indented, with a final newline', () => {
    expect(readText(path.join(PROMPTS_DIR, LOCK_FILE))).toBe(serialiseLock(readLock()));
  });

  it('releases the three starter prompts on preamble v1', () => {
    const lock = readLock();
    expect(Object.keys(lock.preambles)).toContain('v1');
    expect(Object.keys(lock.prompts)).toEqual(
      expect.arrayContaining(['koi-pond@v1', 'owl-at-dusk@v1', 'tulip-bloom@v1']),
    );
  });

  // Preamble v2 brought the solid-backing pair. The v1 entries keep their five keys and the hashes they were
  // released with; verifyLock above proves the composer still gives them.
  it('keeps the v1 compositions as released, five keys each', () => {
    const lock = readLock();
    for (const [label, entry] of Object.entries(lock.prompts)) {
      if (entry.preamble !== 1) continue;
      expect(Object.keys(entry.composed).sort(), label).toEqual(
        Object.keys(COMPOSE_COMBINATIONS).sort(),
      );
    }
    expect(lock.prompts['owl-at-dusk@v1']!.composed).toEqual({
      'agentic/web-off/subagents-off':
        '4e12a063065f0cb78033a419e7ec44b0018af24ca1f98ffddf224800980bfc8c',
      'agentic/web-off/subagents-on':
        '8b5fdd24ea5eb5b7621d5a95c94bc68b830bf5cc08ce0611c51b51a70998f986',
      'agentic/web-on/subagents-off':
        'a4623a2a935fef8700a9e7b7e6277572c325793613e75eb0961a3867e3728f5e',
      'agentic/web-on/subagents-on':
        '958f21dee1ef4ea74d4f245b9e9cab3688a6e349610d5c17137b664feefa831a',
      'one-shot': '4ddec442a29c0d6b1443d4d46deed34c00af69fd144b367bb50d73475afc8114',
    });
  });

  it('releases the prompts on preambles v2 and v3 with ten distinct compositions each', () => {
    const lock = readLock();
    expect(Object.keys(lock.preambles)).toEqual(expect.arrayContaining(['v2', 'v3']));
    const preambleOf = { 'owl-at-dusk@v2': 2, 'owl-awakens@v1': 2, 'owl-at-dusk-alive@v1': 3 };
    for (const [label, preamble] of Object.entries(preambleOf)) {
      const entry = lock.prompts[label];
      expect(entry?.preamble, label).toBe(preamble);
      expect(Object.keys(entry!.composed).sort(), label).toEqual(
        Object.keys(SOLID_BACKING_COMBINATIONS).sort(),
      );
      expect(new Set(Object.values(entry!.composed)).size, label).toBe(10);
    }
  });
});

describe('verifyLock', () => {
  let fixture: ReturnType<typeof copyPrompts>;
  beforeEach(() => {
    fixture = copyPrompts();
  });
  afterEach(() => fixture.cleanup());

  const verify = (lock: LockFile = readLock(fixture.dir)) => verifyLock(lock, fixture.dir).problems;
  const patchLock = (edit: (lock: LockFile) => void): LockFile => {
    const lock = structuredClone(readLock(fixture.dir));
    edit(lock);
    return lock;
  };

  it('1: names an edited released file and says to add a new version', () => {
    editFile(fixture.dir, 'tulip-bloom/v1.md', (t) => t.replace('five tulips', 'six tulips'));
    const problems = verify();
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('prompts/tulip-bloom/v1.md');
    expect(problems[0]).toContain(ADD_A_NEW_VERSION);
  });

  it('1: names an edited released preamble', () => {
    editFile(fixture.dir, 'preambles/v1.md', (t) => t.replace('exactly one file', 'one file'));
    expect(verify().join()).toContain('prompts/preambles/v1.md no longer matches');
  });

  it('1: reports a released file that was deleted', () => {
    const lock = patchLock((l) => {
      l.prompts['gone@v1'] = l.prompts['koi-pond@v1']!;
    });
    expect(verify(lock).join()).toContain('prompts/gone/v1.md is released');
  });

  it('treats a CRLF or BOM checkout as unchanged', () => {
    editFile(fixture.dir, 'owl-at-dusk/v1.md', (t) => t.replace(/\n/g, '\r\n'));
    editFile(fixture.dir, 'preambles/v1.md', (t) => `\uFEFF${t.replace(/\n/g, '\r\n')}`);
    expect(verify()).toEqual([]);
  });

  it("2: refuses a lock entry whose preamble disagrees with the file's front matter", () => {
    const lock = patchLock((l) => {
      l.prompts['koi-pond@v1']!.preamble = 2;
      l.preambles['v2'] = l.preambles['v1']!;
    });
    expect(verify(lock).join()).toMatch(/koi-pond\/v1\.md uses preamble 1, but lock\.json says/);
  });

  it('2: refuses a released file whose front matter disagrees with its path', () => {
    const v1 = readText(path.join(fixture.dir, 'koi-pond', 'v1.md'));
    writeFileSync(path.join(fixture.dir, 'koi-pond', 'v2.md'), v1);
    const lock = patchLock((l) => {
      l.prompts['koi-pond@v2'] = l.prompts['koi-pond@v1']!;
    });
    expect(verify(lock).join()).toMatch(/koi-pond\/v2\.md says koi-pond v1/);
  });

  it('3: refuses a released prompt on a preamble that is not locked', () => {
    const lock = patchLock((l) => {
      delete l.preambles['v1'];
    });
    expect(verify(lock).join()).toMatch(
      /tulip-bloom@v1 is released on preamble v1, which is not in lock\.json/,
    );
  });

  it('4: refuses a composed text that changed although no file did', () => {
    const lock = patchLock((l) => {
      l.prompts['owl-at-dusk@v1']!.composed['one-shot'] = 'f'.repeat(64);
    });
    const problems = verify(lock);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/Composing owl-at-dusk@v1 \(one-shot\)/);
    expect(problems[0]).toContain('new preamble version');
  });

  it('4: refuses an entry whose keys do not match its preamble', () => {
    const v1Keys = readLock(fixture.dir).prompts['owl-at-dusk@v1']!.composed;
    const lock = patchLock((l) => {
      l.prompts['owl-awakens@v1']!.composed = { ...v1Keys };
    });
    const problems = verify(lock);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/Composing owl-awakens@v1 \(.*solid-backing-on/);
  });

  it('1: names an edited released prompt on preamble v2', () => {
    editFile(fixture.dir, 'owl-awakens/v1.md', (t) => t.replace('two seconds', 'four seconds'));
    const problems = verify();
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('prompts/owl-awakens/v1.md');
    expect(problems[0]).toContain(ADD_A_NEW_VERSION);
  });

  it('1: names an edited solid-backing sentence in preamble v2', () => {
    editFile(fixture.dir, 'preambles/v2.md', (t) =>
      t.replace('Solid backing is allowed.', 'Go ahead.'),
    );
    const problems = verify();
    expect(problems.some((p) => p.includes('prompts/preambles/v2.md'))).toBe(true);
  });

  it('5: refuses a lock file that does not follow the format', () => {
    const good = readLock(fixture.dir);
    const bad: unknown[] = [
      { ...good, format: 2 },
      { preambles: good.preambles, prompts: good.prompts },
      { ...good, prompts: { 'koi-pond/v1.md': good.prompts['koi-pond@v1'] } },
      patchLock((l) => {
        delete (l.prompts['koi-pond@v1']!.composed as Record<string, string>)['one-shot'];
      }),
      patchLock((l) => {
        l.prompts['koi-pond@v1']!.sha256 = 'ABC';
      }),
      // A mix of the two key sets is neither format.
      patchLock((l) => {
        const c = l.prompts['owl-awakens@v1']!.composed as Record<string, string>;
        delete c['one-shot/solid-backing-on'];
        c['one-shot'] = 'f'.repeat(64);
      }),
    ];
    for (const lock of bad) {
      writeFileSync(path.join(fixture.dir, LOCK_FILE), JSON.stringify(lock));
      expect(() => readLock(fixture.dir), JSON.stringify(lock).slice(0, 80)).toThrow(
        /does not follow the format/,
      );
    }
  });

  it('never fails on a draft, even one that does not parse', () => {
    writeFileSync(path.join(fixture.dir, 'koi-pond', 'v2.md'), 'not even front matter');
    expect(listVersionFiles(fixture.dir)).toContain('koi-pond/v2.md');
    expect(verify()).toEqual([]);
  });
});

describe('releaseVersion', () => {
  let fixture: ReturnType<typeof copyPrompts>;
  beforeEach(() => {
    fixture = copyPrompts();
  });
  afterEach(() => fixture.cleanup());

  const addV2 = (edit: (t: string) => string = (t) => t) => {
    const v1 = path.join(fixture.dir, 'tulip-bloom', 'v1.md');
    const text = edit(
      readText(v1).replace('version: 1', 'version: 2').replace('five tulips', 'seven tulips'),
    );
    writeFileSync(path.join(fixture.dir, 'tulip-bloom', 'v2.md'), text, 'utf8');
  };

  it('adds a new version with its composed hashes and keeps the old entries', () => {
    addV2();
    const before = readLock(fixture.dir);
    const now = new Date('2026-12-01T10:00:00.000Z');
    const result = releaseVersion('tulip-bloom@v2', fixture.dir, now);
    const after = readLock(fixture.dir);
    expect(result.key).toBe('tulip-bloom/v2.md');
    expect(result.preambleReleased).toBeUndefined();
    const entry = after.prompts['tulip-bloom@v2']!;
    expect(entry).toMatchObject({
      sha256: result.sha256,
      releasedAt: now.toISOString(),
      preamble: 1,
    });
    expect(Object.keys(entry.composed).sort()).toEqual(Object.keys(COMPOSE_COMBINATIONS).sort());
    expect(new Set(Object.values(entry.composed)).size).toBe(5);
    delete after.prompts['tulip-bloom@v2'];
    expect(after).toEqual(before);
    expect(verifyLock(after, fixture.dir).problems).toEqual([]);
  });

  it('releases a preamble that is not locked yet together with the prompt', () => {
    const preamble = readText(path.join(fixture.dir, 'preambles', 'v1.md'));
    writeFileSync(
      path.join(fixture.dir, 'preambles', 'v9.md'),
      preamble.replace('version: 1', 'version: 9').replace('exactly one file', 'one single file'),
    );
    addV2((t) => t.replace('preamble: 1', 'preamble: 9'));
    const result = releaseVersion('tulip-bloom@v2', fixture.dir);
    expect(result.preambleReleased).toBe('preambles/v9.md');
    const lock = readLock(fixture.dir);
    expect(lock.preambles['v9']).toBeDefined();
    expect(lock.prompts['tulip-bloom@v2']!.preamble).toBe(9);
    expect(verifyLock(lock, fixture.dir).problems).toEqual([]);
  });

  it('releases a prompt on a preamble with the solid-backing pair with all ten compositions', () => {
    addV2((t) => t.replace('preamble: 1', 'preamble: 2'));
    releaseVersion('tulip-bloom@v2', fixture.dir);
    const entry = readLock(fixture.dir).prompts['tulip-bloom@v2']!;
    expect(Object.keys(entry.composed).sort()).toEqual(
      Object.keys(SOLID_BACKING_COMBINATIONS).sort(),
    );
    expect(verifyLock(readLock(fixture.dir), fixture.dir).problems).toEqual([]);
  });

  it('refuses to overwrite an existing entry', () => {
    expect(() => releaseVersion('tulip-bloom@v1', fixture.dir)).toThrow(/never overwritten/);
  });

  it('refuses a file that does not validate, and writes nothing', () => {
    addV2((t) => t.replace('tier: animated', 'tier: wobbly'));
    const before = readText(path.join(fixture.dir, LOCK_FILE));
    expect(() => releaseVersion('tulip-bloom@v2', fixture.dir)).toThrow(
      /tulip-bloom\/v2\.md.*tier/,
    );
    expect(readText(path.join(fixture.dir, LOCK_FILE))).toBe(before);
  });

  it('refuses a prompt on a released preamble that was edited since', () => {
    addV2();
    editFile(fixture.dir, 'preambles/v1.md', (t) => t.replace('exactly one file', 'one file'));
    expect(() => releaseVersion('tulip-bloom@v2', fixture.dir)).toThrow(
      /preambles\/v1\.md no longer matches/,
    );
  });

  it('refuses a missing file, a preamble and a malformed label', () => {
    expect(() => releaseVersion('tulip-bloom@v9', fixture.dir)).toThrow(/does not exist/);
    expect(() => releaseVersion('preambles@v1', fixture.dir)).toThrow(/released together/);
    for (const label of ['tulip-bloom', 'tulip-bloom@v0', 'Tulip Bloom@v1', 'tulip-bloom 2']) {
      expect(() => releaseVersion(label, fixture.dir), label).toThrow(/<slug>@v<N>/);
    }
  });

  it('writes a lock file in the canonical form', () => {
    addV2();
    releaseVersion('tulip-bloom@v2', fixture.dir);
    const text = readText(path.join(fixture.dir, LOCK_FILE));
    expect(text).toBe(serialiseLock(readLock(fixture.dir)));
    expect(text.endsWith('}\n')).toBe(true);
    // A rewrite of an unchanged lock is byte-identical, whatever order the keys came in.
    const lock = readLock(fixture.dir);
    writeLock({ prompts: lock.prompts, preambles: lock.preambles, format: 1 }, fixture.dir);
    expect(readText(path.join(fixture.dir, LOCK_FILE))).toBe(text);
  });
});
