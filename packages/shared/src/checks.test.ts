import { describe, expect, it } from 'vitest';
import {
  CHECK_IDS,
  CHECKS,
  DEFAULT_CHECK_PLAN,
  HARD_CHECK_IDS,
  MAX_DETAILS_JSON_BYTES,
  RUNTIME_CHECK_IDS,
  STATIC_CHECK_IDS,
  applicability,
  checkJobPayloadSchema,
  checkResultUploadSchema,
} from './checks.ts';

describe('check registry', () => {
  it('has every check of the design, once, each with a version', () => {
    const ids = CHECKS.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual([...CHECK_IDS].sort());
    for (const c of CHECKS) expect(c.version).toBeGreaterThanOrEqual(1);
  });

  it('runs single-file, size and no-navigation in the server and the rest in the worker', () => {
    expect(STATIC_CHECK_IDS).toEqual(['single-file', 'size', 'no-navigation']);
    expect(RUNTIME_CHECK_IDS).toContain('glyph-medium');
    expect(RUNTIME_CHECK_IDS).toEqual(expect.arrayContaining(['interaction', 'media-input']));
    expect(RUNTIME_CHECK_IDS).not.toContain('size');
  });

  it('never makes fps a hard check', () => {
    expect(HARD_CHECK_IDS).not.toContain('fps');
    expect(HARD_CHECK_IDS).toEqual(
      expect.arrayContaining([
        'single-file',
        'size',
        'no-network',
        'renders',
        'glyph-medium',
        'interaction',
        'media-input',
      ]),
    );
  });
});

describe('applicability', () => {
  it("follows the version's checks first", () => {
    expect(applicability('animates', 'static', { animates: 'required' })).toBe('applies');
    expect(applicability('renders', 'animated', { renders: 'n/a' })).toBe('n/a');
  });

  it('falls back to the tier', () => {
    expect(applicability('animates', 'static', {})).toBe('n/a');
    expect(applicability('animates', 'animated', {})).toBe('applies');
    expect(applicability('interaction', 'animated', {})).toBe('n/a');
    expect(applicability('interaction', 'interactive', {})).toBe('applies');
    expect(applicability('media-input', 'media', {})).toBe('applies');
    expect(applicability('glyph-medium', 'static', {})).toBe('applies');
  });
});

describe('check job schemas', () => {
  it('accepts the default plan', () => {
    const payload = {
      outputId: '01J0000000000000000000000',
      plan: { ...DEFAULT_CHECK_PLAN, skip: [] },
    };
    expect(checkJobPayloadSchema.parse(payload)).toEqual(payload);
  });

  it('caps the details a worker may store', () => {
    const upload = {
      checkId: 'no-errors',
      checkerVersion: 1,
      status: 'fail',
      value: 1,
      details: { messages: ['x'.repeat(MAX_DETAILS_JSON_BYTES)] },
    };
    expect(checkResultUploadSchema.safeParse(upload).success).toBe(false);
    expect(
      checkResultUploadSchema.safeParse({ ...upload, details: { messages: ['x'] } }).success,
    ).toBe(true);
    expect(checkResultUploadSchema.safeParse({ ...upload, value: Infinity }).success).toBe(false);
  });
});
