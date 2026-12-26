import { describe, expect, it } from 'vitest';
import {
  checkCriteria,
  defaultCriteria,
  overallScore,
  rubricSchema,
  type Rubric,
} from './scores.ts';

const anchors = { 1: 'bad', 3: 'fine', 5: 'great' };
const ALL = ['static', 'animated', 'interactive', 'media'] as const;

// The shape of rubric v1: two criteria at 1.5, motion for moving tiers, interaction and conversion for one tier.
const rubric: Rubric = rubricSchema.parse({
  version: 1,
  title: 'Test rubric',
  criteria: [
    { id: 'fidelity', name: 'Fidelity', weight: 1.5, tiers: ALL, anchors },
    { id: 'appeal', name: 'Visual appeal', weight: 1.5, tiers: ALL, anchors },
    { id: 'technical', name: 'Technical', weight: 1, tiers: ALL, anchors },
    {
      id: 'motion',
      name: 'Motion',
      weight: 1,
      tiers: ['animated', 'interactive', 'media'],
      anchors,
    },
    { id: 'interaction', name: 'Interaction', weight: 1, tiers: ['interactive'], anchors },
    { id: 'conversion', name: 'Conversion', weight: 1, tiers: ['media'], anchors },
  ],
});

describe('overallScore', () => {
  it('maps 1 to 0 and 5 to 100', () => {
    const ones = { fidelity: 1, appeal: 1, technical: 1, motion: 1 };
    const fives = { fidelity: 5, appeal: 5, technical: 5, motion: 5 };
    expect(overallScore(rubric, 'animated', ones)).toBe(0);
    expect(overallScore(rubric, 'animated', fives)).toBe(100);
  });

  it('weights criteria: 1.5 counts one and a half times', () => {
    // (5*1.5 + 1*1.5 + 3*1) / 4 = 3.0 -> 50
    expect(overallScore(rubric, 'static', { fidelity: 5, appeal: 1, technical: 3 })).toBe(50);
    // (5*1.5 + 5*1.5 + 1*1) / 4 = 4.0 -> 75
    expect(overallScore(rubric, 'static', { fidelity: 5, appeal: 5, technical: 1 })).toBe(75);
  });

  it('leaves out criteria that do not apply to the tier, even with a number', () => {
    const values = { fidelity: 3, appeal: 3, technical: 3, motion: 5, interaction: 5 };
    expect(overallScore(rubric, 'static', values)).toBe(50);
    // For an interactive piece both count: (3*1.5*2 + 3 + 5 + 5) / 6 = 3.667 -> 66.67
    expect(overallScore(rubric, 'interactive', values)).toBeCloseTo(66.667, 2);
  });

  it('leaves out n/a and missing values, and is null when nothing is left', () => {
    expect(
      overallScore(rubric, 'media', {
        fidelity: 'n/a',
        appeal: 5,
        technical: null,
        motion: 1,
        conversion: undefined,
      }),
    ).toBe((((5 * 1.5 + 1) / 2.5 - 1) / 4) * 100);
    expect(overallScore(rubric, 'static', { motion: 5, interaction: 5 })).toBeNull();
    expect(overallScore(rubric, 'static', {})).toBeNull();
  });
});

describe('defaultCriteria and checkCriteria', () => {
  it('starts non-applicable criteria at n/a and applicable ones unpicked', () => {
    expect(defaultCriteria(rubric, 'animated')).toEqual({
      fidelity: null,
      appeal: null,
      technical: null,
      motion: null,
      interaction: 'n/a',
      conversion: 'n/a',
    });
  });

  it('accepts a complete score for the tier', () => {
    expect(
      checkCriteria(rubric, 'media', {
        fidelity: 4,
        appeal: 2,
        technical: 3,
        motion: 5,
        interaction: 'n/a',
        conversion: 1,
      }),
    ).toEqual([]);
  });

  it('names every problem: unpicked, n/a where it applies, a number where it does not, out of range, unknown', () => {
    const problems = checkCriteria(rubric, 'static', {
      fidelity: 'n/a',
      appeal: 6,
      technical: 2.5,
      motion: 3,
      conversion: 'n/a',
      colour: 4,
    });
    expect(problems).toEqual([
      '"colour" is not a criterion of rubric v1.',
      'Fidelity applies to static pieces: pick a score from 1 to 5.',
      'Visual appeal applies to static pieces: pick a score from 1 to 5.',
      'Technical applies to static pieces: pick a score from 1 to 5.',
      'Motion does not apply to static pieces and must be n/a.',
      'Interaction does not apply to static pieces and must be n/a.',
    ]);
  });
});

describe('rubricSchema', () => {
  it('refuses duplicate ids, a tier without criteria and missing anchors', () => {
    const base = { version: 1, title: 'x' };
    expect(
      rubricSchema.safeParse({
        ...base,
        criteria: [
          { id: 'a', name: 'A', weight: 1, tiers: ALL, anchors },
          { id: 'a', name: 'B', weight: 1, tiers: ALL, anchors },
        ],
      }).success,
    ).toBe(false);
    expect(
      rubricSchema.safeParse({
        ...base,
        criteria: [{ id: 'a', name: 'A', weight: 1, tiers: ['static'], anchors }],
      }).success,
    ).toBe(false);
    expect(
      rubricSchema.safeParse({
        ...base,
        criteria: [{ id: 'a', name: 'A', weight: 1, tiers: ALL, anchors: { 1: 'x', 5: 'y' } }],
      }).success,
    ).toBe(false);
  });
});
