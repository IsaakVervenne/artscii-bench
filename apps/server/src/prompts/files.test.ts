import { describe, expect, it } from 'vitest';
import { PromptFileError, normalise, parsePreamble, parsePrompt, sha256 } from './files.ts';

const PROMPT = `---
slug: tulip-bloom
version: 3
tier: animated
title: Tulip bloom
preamble: 1
duration_s: 12          # loop length the piece should aim for
size_limit_kb: 150
viewports: [1280x720, 1080x1920]
checks: { animates: required, interaction: n/a }
---
Grow a bouquet of five tulips.
`;

const PREAMBLE = `---
version: 2
web:
  allowed: Search if you like.
  forbidden: Do not search the web.
subagents:
  allowed: Subagents are fine.
  forbidden: Do not start subagents.
---
<!-- block: rules -->
Rule one.

Rule two.
<!-- block: agentic -->
Write index.html.
<!-- block: one-shot -->
Reply with one block.
`;

describe('parsePrompt', () => {
  it('reads the documented front matter, body and params', () => {
    const p = parsePrompt('tulip-bloom/v3.md', PROMPT);
    expect(p.slug).toBe('tulip-bloom');
    expect(p.version).toBe(3);
    expect(p.frontMatter.tier).toBe('animated');
    expect(p.frontMatter.checks).toEqual({ animates: 'required', interaction: 'n/a' });
    expect(p.params).toEqual({
      duration_s: 12,
      size_limit_kb: 150,
      viewports: ['1280x720', '1080x1920'],
    });
    expect(p.body).toBe('Grow a bouquet of five tulips.');
    expect(p.sha256).toBe(sha256(PROMPT));
  });

  it('hashes CRLF and LF checkouts alike', () => {
    const crlf = parsePrompt('tulip-bloom/v3.md', PROMPT.replace(/\n/g, '\r\n'));
    expect(crlf.sha256).toBe(parsePrompt('tulip-bloom/v3.md', PROMPT).sha256);
    expect(normalise('\uFEFFa\r\nb')).toBe('a\nb');
  });

  it('refuses a file whose folder or name does not match its front matter', () => {
    expect(() => parsePrompt('koi-pond/v3.md', PROMPT)).toThrow(/folder must be the slug/);
    expect(() => parsePrompt('tulip-bloom/v2.md', PROMPT)).toThrow(/folder must be the slug/);
  });

  it('names the file and the field when the front matter is invalid', () => {
    const bad = PROMPT.replace('size_limit_kb: 150', 'size_limt_kb: 150');
    expect(() => parsePrompt('tulip-bloom/v3.md', bad)).toThrow(PromptFileError);
    expect(() => parsePrompt('tulip-bloom/v3.md', bad)).toThrow(/prompts\/tulip-bloom\/v3\.md/);
  });

  it('refuses a file without front matter or without a body', () => {
    expect(() => parsePrompt('tulip-bloom/v3.md', 'Just text')).toThrow(/no front matter/);
    expect(() =>
      parsePrompt('tulip-bloom/v3.md', PROMPT.replace('Grow a bouquet of five tulips.\n', '')),
    ).toThrow(/no body/);
  });
});

describe('parsePreamble', () => {
  it('splits the body into the three blocks and reads the lines', () => {
    const p = parsePreamble('preambles/v2.md', PREAMBLE);
    expect(p.version).toBe(2);
    expect(p.blocks).toEqual({
      rules: 'Rule one.\n\nRule two.',
      agentic: 'Write index.html.',
      'one-shot': 'Reply with one block.',
    });
    expect(p.lines.web.forbidden).toBe('Do not search the web.');
    expect(p.lines.subagents.forbidden).toBe('Do not start subagents.');
  });

  it('refuses a missing block, an unknown block and text outside a block', () => {
    const noOneShot = PREAMBLE.replace('<!-- block: one-shot -->\nReply with one block.\n', '');
    expect(() => parsePreamble('preambles/v2.md', noOneShot)).toThrow(/missing the "one-shot"/);
    const unknown = PREAMBLE.replace('block: agentic', 'block: agentik');
    expect(() => parsePreamble('preambles/v2.md', unknown)).toThrow(/unknown blocks agentik/);
    const stray = PREAMBLE.replace('<!-- block: rules -->', 'Hello\n<!-- block: rules -->');
    expect(() => parsePreamble('preambles/v2.md', stray)).toThrow(/before its first/);
  });

  it('refuses a version that does not match the file name', () => {
    expect(() => parsePreamble('preambles/v1.md', PREAMBLE)).toThrow(/must match/);
  });

  // The solid_backing pair (ADR 0025) and its slot in the rules block come together.
  const SOLID = PREAMBLE.replace(
    '---\n<!-- block: rules -->',
    'solid_backing:\n  allowed: Backing is fine.\n  forbidden: No backing.\n---\n<!-- block: rules -->',
  ).replace('Rule two.', '- {{solid-backing}}');

  it('reads the solid_backing pair and keeps the slot in the rules block', () => {
    const p = parsePreamble('preambles/v2.md', SOLID);
    expect(p.lines.solidBacking).toEqual({ allowed: 'Backing is fine.', forbidden: 'No backing.' });
    expect(p.blocks.rules).toBe('Rule one.\n\n- {{solid-backing}}');
    expect(parsePreamble('preambles/v2.md', PREAMBLE).lines.solidBacking).toBeUndefined();
  });

  it('refuses a pair without exactly one slot in the rules block, and a slot without a pair', () => {
    const noSlot = SOLID.replace('- {{solid-backing}}', 'Rule two.');
    expect(() => parsePreamble('preambles/v2.md', noSlot)).toThrow(/exactly once/);
    const twice = SOLID.replace('Rule one.', '{{solid-backing}}');
    expect(() => parsePreamble('preambles/v2.md', twice)).toThrow(/exactly once/);
    const elsewhere = SOLID.replace('- {{solid-backing}}', 'Rule two.').replace(
      'Write index.html.',
      '{{solid-backing}}',
    );
    expect(() => parsePreamble('preambles/v2.md', elsewhere)).toThrow(/exactly once/);
    const noPair = PREAMBLE.replace('Rule two.', '- {{solid-backing}}');
    expect(() => parsePreamble('preambles/v2.md', noPair)).toThrow(/no solid_backing pair/);
  });
});
