import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, REPO_ROOT, resolveDataDir } from './config.ts';

describe('resolveDataDir', () => {
  const root = path.resolve('/repo');

  it('defaults to ./data at the repo root', () => {
    expect(resolveDataDir({}, root)).toBe(path.join(root, 'data'));
    expect(resolveDataDir({ DATA_DIR: '  ' }, root)).toBe(path.join(root, 'data'));
  });

  it('resolves a relative DATA_DIR against the repo root, not the cwd', () => {
    expect(resolveDataDir({ DATA_DIR: 'var/artscii' }, root)).toBe(
      path.join(root, 'var', 'artscii'),
    );
  });

  it('keeps an absolute DATA_DIR', () => {
    const abs = path.resolve('/srv/artscii-data');
    expect(resolveDataDir({ DATA_DIR: abs }, root)).toBe(abs);
  });

  it('points REPO_ROOT at the folder that holds the root package.json', () => {
    expect(path.resolve(REPO_ROOT, 'apps', 'server')).toBe(path.resolve(import.meta.dirname, '..'));
  });
});

describe('loadConfig', () => {
  it('uses loopback and port 8787 by default', () => {
    const config = loadConfig({});
    expect(config.host).toBe('127.0.0.1');
    expect(config.port).toBe(8787);
  });

  it('rejects a port that is not a number', () => {
    expect(() => loadConfig({ PORT: 'abc' })).toThrow(/PORT must be/);
  });
});
