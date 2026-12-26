// The stripper (ADR 0019): what a judge reads of an output's source. Models sometimes sign their
// work (a comment, a generator meta tag, a console line), and a judge that knows the author is no longer blind. So
// before the source is staged as `source.untrusted.txt` it loses its HTML comments, its <meta> tags and every
// string that names a model or a provider.
//
// This is a hurdle for honest signatures, not a guarantee: a piece can spell a name out of character codes. The
// judge still never sees the model, target or host from ArtSCII itself.

/** What a removed name becomes, so the judge sees that something was there. */
export const REDACTED = '[redacted]';

/**
 * What may follow a name as part of a model id (`claude-opus-5-5`, `gpt-4o`, `gpt5`, `qwen2.5-coder`): a run that
 * starts with a digit, then segments that each start with one `-`, `_` or `.`. Never a space, so `Claude made this`
 * loses only the name; never a letter right after the name, so `claudette` or `gptr` stay; and every segment needs
 * its separator, so a long run of letters cannot backtrack.
 */
const ID = '(?:\\d[a-z0-9]*)?(?:[-_.][a-z0-9]+)*';

/**
 * Every name a judge must not read, in one place. Each entry is a regular expression source, matched without
 * regard to case and only as a whole word (letters, digits and `_` around it end the match), so `coherent` or
 * `metadata` stay as they are. A name that is also an everyday word (`cursor`, `meta`, `opus`, `sonnet`, `haiku`)
 * is listed only in a shape that names the model.
 * Longer shapes come before their prefixes (`claude ?code` before `claude…`): the first alternative that
 * matches wins.
 */
export const MODEL_NAME_PATTERNS: readonly string[] = [
  // The harness and the app that run the models; a source that names them names its route in.
  'claude ?code',
  't3 ?code',
  'artscii-runner',
  // Anthropic
  'anthropic',
  `claude${ID}`,
  '(?:opus|sonnet|haiku|fable)[-_ ]?\\d+(?:[-_.]\\d+)*',
  // Google
  'google',
  'deepmind',
  // A version and a variant written with spaces, as in "Gemini 4 Neon": the whole name goes, not just its
  // first word.
  'gemini[-_ ]\\d+(?:[-_.]\\d+)*(?:[-_ ](?:neon|pro|flash|ultra|nano|lite))*',
  `gemini${ID}`,
  `gemma${ID}`,
  'bard',
  'antigravity',
  // OpenAI
  'openai',
  'chat ?gpt',
  `gpt${ID}`,
  'codex',
  'o[134](?:-mini|-pro|-preview)',
  // Others behind T3's providers or often named in signatures
  `deep ?seek${ID}`,
  `llama${ID}`,
  'meta ai',
  `mistral${ID}`,
  `mixtral${ID}`,
  `qwen${ID}`,
  'alibaba',
  `grok${ID}`,
  'x\\.?ai',
  'copilot',
  'perplexity',
  'kimi',
  'moonshot ?ai',
  'kiro',
  'cohere',
  // `phi-\\d+` and then ID, written so that the two never compete for the same digits.
  'phi-(?:\\d\\d[a-z0-9]*|\\d)(?:[-_.][a-z0-9]+)*',
];

const NAMES = new RegExp(
  `(?<![A-Za-z0-9_])(?:${MODEL_NAME_PATTERNS.join('|')})(?![A-Za-z0-9_])`,
  'gi',
);

/** `<!-- ... -->`, and an unclosed one up to the end, which a browser also treats as a comment. */
const COMMENTS = /<!--[\s\S]*?(?:-->|$)/g;
/** Any <meta ...> tag, generator, author and refresh alike; it carries nothing a judge needs. */
const META = /<meta\b[^>]*>/gi;

export interface Stripped {
  text: string;
  comments: number;
  metas: number;
  names: number;
}

/** Strips one output's HTML for a judge. Pure: the stored output never changes. */
export function stripSource(html: string): Stripped {
  let comments = 0;
  let metas = 0;
  let names = 0;
  const uncommented = html.replace(COMMENTS, () => {
    comments++;
    return '';
  });
  // Nothing after the last `>` closes, and looking for a `>` from every `<meta` there takes quadratic time.
  const closed = uncommented.lastIndexOf('>') + 1;
  const withoutMeta = uncommented.slice(0, closed).replace(META, () => {
    metas++;
    return '';
  });
  const text = (withoutMeta + uncommented.slice(closed)).replace(NAMES, () => {
    names++;
    return REDACTED;
  });
  return { text, comments, metas, names };
}
