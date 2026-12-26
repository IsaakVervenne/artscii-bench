import { describe, expect, it } from 'vitest';
import { countedRun, fakeRun } from './counted.ts';

describe('countedRun', () => {
  it('names the flag column of the given alias', () => {
    expect(countedRun()).toBe('r.flagged_at IS NULL');
    expect(countedRun('run2')).toBe('run2.flagged_at IS NULL');
  });

  it('refuses anything that is not a plain alias', () => {
    expect(() => countedRun('r; DROP TABLE run')).toThrow('not an SQL alias');
  });
});

describe('fakeRun', () => {
  it('needs the flag and a fake-* host, and refuses anything that is not a plain alias', () => {
    expect(fakeRun('r')).toBe(
      "(r.flagged_at IS NOT NULL AND r.target_id IN (SELECT id FROM target WHERE host_id GLOB 'fake-*'))",
    );
    expect(() => fakeRun('r OR 1')).toThrow('not an SQL alias');
  });
});
