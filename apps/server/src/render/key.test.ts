import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadRenderUrlKey, RENDER_URL_KEY_FILE } from './key.ts';

const dirs: string[] = [];
function tempDataDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'artscii-key-'));
  dirs.push(dir);
  // A subfolder that does not exist yet, like a fresh DATA_DIR.
  return path.join(dir, 'data');
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('loadRenderUrlKey', () => {
  it('generates a 32-byte key under DATA_DIR on first start and reuses it afterwards', () => {
    const dataDir = tempDataDir();
    const first = loadRenderUrlKey({}, dataDir);
    expect(first.source).toBe('generated');
    expect(first.key).toHaveLength(32);
    const stored = readFileSync(path.join(dataDir, RENDER_URL_KEY_FILE), 'utf8').trim();
    expect(Buffer.from(stored, 'base64url').equals(first.key)).toBe(true);

    const second = loadRenderUrlKey({}, dataDir);
    expect(second.source).toBe('file');
    expect(second.key.equals(first.key)).toBe(true);
  });

  it('prefers RENDER_URL_KEY and then writes no file', () => {
    const dataDir = tempDataDir();
    const text = Buffer.alloc(32, 3).toString('base64url');
    const { key, source } = loadRenderUrlKey({ RENDER_URL_KEY: text }, dataDir);
    expect(source).toBe('env');
    expect(key.equals(Buffer.alloc(32, 3))).toBe(true);
    expect(() => readFileSync(path.join(dataDir, RENDER_URL_KEY_FILE))).toThrow();
  });

  it('refuses a RENDER_URL_KEY or key file that is not 32 bytes of base64url', () => {
    const dataDir = tempDataDir();
    for (const bad of ['short', Buffer.alloc(16).toString('base64url'), `${'A'.repeat(43)}=`]) {
      expect(() => loadRenderUrlKey({ RENDER_URL_KEY: bad }, dataDir), bad).toThrow(
        /32 random bytes/,
      );
    }
    loadRenderUrlKey({}, dataDir);
    writeFileSync(path.join(dataDir, RENDER_URL_KEY_FILE), 'not a key\n');
    expect(() => loadRenderUrlKey({}, dataDir)).toThrow(/delete it to generate a new key/);
  });
});
