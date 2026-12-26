import {
  SOLID_BACKING_SLOT,
  composeCombinations,
  versionLabel,
  type ComposeFlags,
  type ComposedPrompt,
} from '@artscii/shared/prompts';
import { sha256, type PreambleFile } from './files.ts';

export interface ComposeInput {
  preamble: Pick<PreambleFile, 'version' | 'lines' | 'blocks'>;
  prompt: { slug: string; version: number; body: string };
  flags: ComposeFlags;
}

/**
 * Builds the text sent to a model: preamble rules, mode block, web line, subagent line, prompt body. A preamble
 * with a `solid_backing` pair (v2 on, ADR 0025) has the chosen sentence put where its rules block says
 * `{{solid-backing}}`; for one without, the rules block goes in as it is and the flag is recorded as null.
 *
 * The composer adds nothing but blank lines between the parts. Every word comes from a locked file, so a
 * prompt version, its preamble version and the flags fully determine the text and its hash; changing this
 * function's output for the same inputs would make `composed_sha256` of old and new runs disagree.
 */
export function composePrompt({ preamble, prompt, flags }: ComposeInput): ComposedPrompt {
  // One-shot mode gets one reply and no tools, so it can neither search nor start subagents.
  const oneShot = flags.mode === 'one-shot';
  const webAllowed = oneShot ? false : flags.webAllowed;
  const subagentsAllowed = oneShot ? false : flags.subagentsAllowed;
  const solidBacking = preamble.lines.solidBacking;
  const solidBackingAllowed = solidBacking ? flags.solidBackingAllowed === true : null;
  // A function, so a `$` in the sentence is not read as a replacement pattern.
  const rules = solidBacking
    ? preamble.blocks.rules.replace(SOLID_BACKING_SLOT, () =>
        solidBackingAllowed ? solidBacking.allowed : solidBacking.forbidden,
      )
    : preamble.blocks.rules;

  const text = [
    rules,
    preamble.blocks[flags.mode],
    webAllowed ? preamble.lines.web.allowed : preamble.lines.web.forbidden,
    subagentsAllowed ? preamble.lines.subagents.allowed : preamble.lines.subagents.forbidden,
    prompt.body,
  ]
    .map((part) => part.trim())
    .join('\n\n');

  return {
    label: versionLabel(prompt.slug, prompt.version),
    preambleVersion: preamble.version,
    mode: flags.mode,
    webAllowed,
    subagentsAllowed,
    solidBackingAllowed,
    text: `${text}\n`,
    sha256: sha256(`${text}\n`),
  };
}

/**
/**
 * Every combination a run can have, composed: the texts behind the `composed` field of a lock entry. Its keys follow
 * the preamble: five without a `solid_backing` pair, ten with one. The Prompts page shows these, and the lock
 * check hashes the same call, so the page never shows a variant the lock does not hold.
 */
export function composeVariants(
  preamble: ComposeInput['preamble'],
  prompt: ComposeInput['prompt'],
): Record<string, ComposedPrompt> {
  const entries = Object.entries(
    composeCombinations(preamble.lines.solidBacking !== undefined),
  ).map(([key, flags]) => [key, composePrompt({ preamble, prompt, flags })] as const);
  return Object.fromEntries(entries);
}

/** The composed hash for every combination a run can have: the `composed` field of a lock entry. */
export function composedHashes(
  preamble: ComposeInput['preamble'],
  prompt: ComposeInput['prompt'],
): Record<string, string> {
  const entries = Object.entries(composeVariants(preamble, prompt)).map(
    ([key, composed]) => [key, composed.sha256] as const,
  );
  return Object.fromEntries(entries);
}
