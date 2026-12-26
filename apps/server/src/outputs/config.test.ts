import { describe, expect, it } from 'vitest';
import {
  DEFAULT_OUTPUT_MAX_BYTES,
  formatBytes,
  loadOutputConfig,
  tooLargeMessage,
} from './config.ts';

describe('loadOutputConfig', () => {
  it('defaults to 2 MB', () => {
    expect(loadOutputConfig({})).toEqual({ maxBytes: 2 * 1024 * 1024 });
    expect(loadOutputConfig({ OUTPUT_MAX_BYTES: ' ' }).maxBytes).toBe(DEFAULT_OUTPUT_MAX_BYTES);
  });

  it('reads OUTPUT_MAX_BYTES', () => {
    expect(loadOutputConfig({ OUTPUT_MAX_BYTES: '500000' }).maxBytes).toBe(500_000);
  });

  it('refuses a value that is not a sensible whole number of bytes', () => {
    for (const raw of ['abc', '1.5', '10', '-1', String(1024 ** 3)]) {
      expect(() => loadOutputConfig({ OUTPUT_MAX_BYTES: raw }), raw).toThrow(/OUTPUT_MAX_BYTES/);
    }
  });
});

describe('size messages', () => {
  it('formats sizes in bytes, KB and MB', () => {
    expect(formatBytes(512)).toBe('512 bytes');
    expect(formatBytes(4096)).toBe('4 KB');
    expect(formatBytes(2.5 * 1024 * 1024)).toBe('2.5 MB');
  });

  it('names both sizes and the setting to change', () => {
    expect(tooLargeMessage(3 * 1024 * 1024, DEFAULT_OUTPUT_MAX_BYTES)).toMatch(
      /^The HTML is 3 MB; .* up to 2 MB\..*OUTPUT_MAX_BYTES/,
    );
  });
});
