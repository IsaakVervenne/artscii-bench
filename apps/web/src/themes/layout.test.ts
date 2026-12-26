import { describe, expect, it } from 'vitest';
import { SETTING_GROUPS } from '@artscii/shared/settings';
import { hasWideLayout, SETTINGS_COLUMNS } from './layout.ts';

describe('two-column forms', () => {
  it('belong to the designed themes only', () => {
    expect(hasWideLayout('panel')).toBe(true);
    expect(hasWideLayout('wire')).toBe(true);
    expect(hasWideLayout('plain')).toBe(false);
    expect(hasWideLayout(undefined)).toBe(false);
  });

  // A design review measured the cards: this split keeps the two columns within one card's height of
  // each other on 1500, 2000 and 2560. Every group sits in exactly one column, so a new group fails here.
  it('put the settings groups in a fixed, balanced column each', () => {
    expect(SETTINGS_COLUMNS).toEqual([
      ['runs', 'judges', 'timeouts'],
      ['hosts', 'headline', 'limits', 'loop', 'calibration'],
    ]);
    expect([...SETTINGS_COLUMNS[0], ...SETTINGS_COLUMNS[1]].sort()).toEqual(
      [...SETTING_GROUPS].sort(),
    );
  });
});
