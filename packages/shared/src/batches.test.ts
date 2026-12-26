import { describe, expect, it } from 'vitest';
import { effortOptions, matchEffort, offeredEffortsText } from './batches.ts';
import type { OptionCapability } from './launcher.ts';

// A Codex instance's options: only reasoningEffort is an effort.
const CODEX: OptionCapability[] = [
  { id: 'reasoningEffort', values: ['low', 'medium', 'high'], default: 'low' },
  { id: 'serviceTier', values: ['default', 'priority'], default: 'default' },
  { id: 'cyberAccessProgram', values: ['standard'], default: 'standard' },
  { id: 'fastMode', values: ['true', 'false'], default: null },
];

describe('reasoning effort options', () => {
  it('leaves out switches and the Codex selects that are no effort', () => {
    expect(effortOptions(CODEX).map((o) => o.id)).toEqual(['reasoningEffort']);
    expect(offeredEffortsText(CODEX)).toBe('reasoningEffort: low, medium, high');
  });

  it('matches an effort only against reasoningEffort', () => {
    expect(matchEffort(CODEX, 'high')).toEqual({ ok: true, options: { reasoningEffort: 'high' } });
    expect(matchEffort(CODEX, 'priority')).toEqual({ ok: false, reason: 'unknown' });
  });
});
