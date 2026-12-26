import { describe, expect, it } from 'vitest';
import { COMPOSE_COMBINATIONS, SOLID_BACKING_COMBINATIONS } from '@artscii/shared/prompts';
import { composePrompt, composedHashes } from './compose.ts';
import { readLock, sha256 } from './files.ts';
import { verifyLock } from './lock.ts';

const preamble = {
  version: 1,
  lines: {
    web: { allowed: 'WEB-YES', forbidden: 'Do not search the web.' },
    subagents: { allowed: 'SUB-YES', forbidden: 'SUB-NO' },
  },
  blocks: { rules: 'RULES', agentic: 'AGENTIC', 'one-shot': 'ONE-SHOT' },
};
const prompt = { slug: 'tulip-bloom', version: 1, body: 'BODY' };

describe('composePrompt', () => {
  it('joins preamble, mode block, web line, subagent line and body, in that order', () => {
    const c = composePrompt({
      preamble,
      prompt,
      flags: { mode: 'agentic', webAllowed: true, subagentsAllowed: false },
    });
    expect(c.text).toBe('RULES\n\nAGENTIC\n\nWEB-YES\n\nSUB-NO\n\nBODY\n');
    expect(c.sha256).toBe(sha256(c.text));
    expect(c).toMatchObject({
      label: 'tulip-bloom@v1',
      preambleVersion: 1,
      mode: 'agentic',
      webAllowed: true,
      subagentsAllowed: false,
    });
  });

  it('always tells one-shot mode not to search the web and stores the flags as false', () => {
    const c = composePrompt({
      preamble,
      prompt,
      flags: { mode: 'one-shot', webAllowed: true, subagentsAllowed: true },
    });
    expect(c.text).toBe('RULES\n\nONE-SHOT\n\nDo not search the web.\n\nSUB-NO\n\nBODY\n');
    expect(c.webAllowed).toBe(false);
    expect(c.subagentsAllowed).toBe(false);
  });

  it('gives a different hash for every combination of flags', () => {
    const hashes = new Set(
      [true, false].flatMap((web) =>
        [true, false].map(
          (sub) =>
            composePrompt({
              preamble,
              prompt,
              flags: { mode: 'agentic', webAllowed: web, subagentsAllowed: sub },
            }).sha256,
        ),
      ),
    );
    expect(hashes.size).toBe(4);
  });

  it('composes the released files into text that carries every part', () => {
    const { released } = verifyLock(readLock());
    const p1 = released.preambles.get(1)!.file;
    const tulip = released.prompts.find((p) => p.file.key === 'tulip-bloom/v1.md')!.file;
    const c = composePrompt({
      preamble: p1,
      prompt: tulip,
      flags: { mode: 'one-shot', webAllowed: false, subagentsAllowed: false },
    });
    expect(c.text.startsWith(p1.blocks.rules)).toBe(true);
    expect(c.text).toContain(p1.blocks['one-shot']);
    expect(c.text).not.toContain(p1.blocks.agentic);
    expect(c.text).toContain('Do not search the web.');
    expect(c.text).toContain('Do not start subagents.');
    expect(c.text.trimEnd().endsWith(tulip.body)).toBe(true);
  });

  it('composes the released v2 prompts with each solid-backing sentence in the rules block', () => {
    const { released } = verifyLock(readLock());
    const p2 = released.preambles.get(2)!.file;
    const owl = released.prompts.find((p) => p.file.key === 'owl-awakens/v1.md')!.file;
    const lines = p2.lines.solidBacking!;
    const on = composePrompt({
      preamble: p2,
      prompt: owl,
      flags: {
        mode: 'agentic',
        webAllowed: false,
        subagentsAllowed: false,
        solidBackingAllowed: true,
      },
    });
    const off = composePrompt({
      preamble: p2,
      prompt: owl,
      flags: { mode: 'agentic', webAllowed: false, subagentsAllowed: false },
    });
    expect(on.solidBackingAllowed).toBe(true);
    expect(off.solidBackingAllowed).toBe(false);
    expect(on.text).toContain(`- ${lines.allowed}\n`);
    expect(on.text).not.toContain(lines.forbidden);
    expect(off.text).toContain(`- ${lines.forbidden}\n`);
    expect(off.text).not.toContain(lines.allowed);
    for (const c of [on, off]) {
      expect(c.text).not.toContain('{{');
      expect(c.text.trimEnd().endsWith(owl.body)).toBe(true);
    }
  });
});

describe('solid backing (ADR 0025)', () => {
  const v2 = {
    ...preamble,
    version: 2,
    lines: { ...preamble.lines, solidBacking: { allowed: 'BACK-YES $& $1', forbidden: 'BACK-NO' } },
    blocks: { ...preamble.blocks, rules: 'RULES\n- {{solid-backing}}\n- MORE' },
  };

  it('puts the chosen sentence in the slot, as written, in both modes', () => {
    const allowed = composePrompt({
      preamble: v2,
      prompt,
      flags: {
        mode: 'one-shot',
        webAllowed: false,
        subagentsAllowed: false,
        solidBackingAllowed: true,
      },
    });
    expect(allowed.text).toBe(
      'RULES\n- BACK-YES $& $1\n- MORE\n\nONE-SHOT\n\nDo not search the web.\n\nSUB-NO\n\nBODY\n',
    );
    expect(allowed.solidBackingAllowed).toBe(true);
    const forbidden = composePrompt({
      preamble: v2,
      prompt,
      flags: { mode: 'agentic', webAllowed: true, subagentsAllowed: false },
    });
    expect(forbidden.text.startsWith('RULES\n- BACK-NO\n- MORE\n\nAGENTIC')).toBe(true);
    expect(forbidden.solidBackingAllowed).toBe(false);
  });

  it('leaves a preamble without the pair as it was, and records null', () => {
    const flags = { mode: 'agentic', webAllowed: true, subagentsAllowed: false } as const;
    const plain = composePrompt({ preamble, prompt, flags });
    const asked = composePrompt({
      preamble,
      prompt,
      flags: { ...flags, solidBackingAllowed: true },
    });
    expect(asked.text).toBe(plain.text);
    expect(asked.sha256).toBe(plain.sha256);
    expect(asked.solidBackingAllowed).toBeNull();
  });

  it('hashes five combinations without the pair and ten distinct ones with it', () => {
    expect(Object.keys(composedHashes(preamble, prompt)).sort()).toEqual(
      Object.keys(COMPOSE_COMBINATIONS).sort(),
    );
    const hashes = composedHashes(v2, prompt);
    expect(Object.keys(hashes).sort()).toEqual(Object.keys(SOLID_BACKING_COMBINATIONS).sort());
    expect(new Set(Object.values(hashes)).size).toBe(10);
  });
});
