import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { z } from 'zod';
import {
  PREAMBLE_BLOCKS,
  SOLID_BACKING_SLOT,
  emptyLock,
  lockFileSchema,
  preambleFrontMatterSchema,
  promptFrontMatterSchema,
  type LockFile,
  type PreambleBlock,
  type PreambleFrontMatter,
  type PromptFrontMatter,
  type PromptParams,
} from '@artscii/shared/prompts';
import { REPO_ROOT } from '../config.ts';

export const PROMPTS_DIR = path.join(REPO_ROOT, 'prompts');
export const LOCK_FILE = 'lock.json';

const VERSION_FILE = /^v([1-9]\d*)\.md$/;
const FRONT_MATTER = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/;
const BLOCK_MARKER = /^<!-- block: ([a-z-]+) -->$/;

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Git may check a file out with CRLF on Windows and LF elsewhere. Hashes are taken over the LF form, so the
 * same commit hashes the same on Windows, Linux and in Docker.
 */
export function normalise(text: string): string {
  return text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

export interface PreambleFile {
  /** Path below `prompts/`, also the lock key. */
  key: string;
  version: number;
  /** The whole file, normalised; what the database stores and what is hashed. */
  source: string;
  sha256: string;
  /** `solidBacking` is undefined for a preamble without the pair (v1), whose text never mentions it. */
  lines: Pick<PreambleFrontMatter, 'web' | 'subagents'> & {
    solidBacking?: PreambleFrontMatter['solid_backing'];
  };
  blocks: Record<PreambleBlock, string>;
}

export interface PromptFile {
  key: string;
  slug: string;
  version: number;
  source: string;
  sha256: string;
  frontMatter: PromptFrontMatter;
  body: string;
  params: PromptParams;
}

/** A file that failed to parse or validate, with a message that names it. */
export class PromptFileError extends Error {
  override name = 'PromptFileError';
}

function splitFrontMatter(key: string, source: string): { data: unknown; body: string } {
  const match = FRONT_MATTER.exec(source);
  if (!match) {
    throw new PromptFileError(
      `prompts/${key} has no front matter: start the file with a "---" line, the YAML fields, and a closing "---" line.`,
    );
  }
  let data: unknown;
  try {
    data = parseYaml(match[1] ?? '');
  } catch (err) {
    throw new PromptFileError(
      `prompts/${key} has front matter that is not valid YAML: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  return { data, body: (match[2] ?? '').trim() };
}

function validate<S extends z.ZodType>(key: string, schema: S, data: unknown): z.output<S> {
  const result = schema.safeParse(data);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `${i.path.length ? i.path.join('.') : '(front matter)'}: ${i.message}`)
      .join('; ');
    throw new PromptFileError(`prompts/${key} has invalid front matter. ${issues}`);
  }
  return result.data;
}

function versionFromKey(key: string): number {
  const file = key.split('/')[1] ?? '';
  const match = VERSION_FILE.exec(file);
  if (!match)
    throw new PromptFileError(`prompts/${key}: version files are named v<N>.md, e.g. v1.md.`);
  return Number(match[1]);
}

export function parsePreamble(key: string, raw: string): PreambleFile {
  const source = normalise(raw);
  const { data, body } = splitFrontMatter(key, source);
  const fm = validate(key, preambleFrontMatterSchema, data);
  if (fm.version !== versionFromKey(key)) {
    throw new PromptFileError(
      `prompts/${key} says version ${fm.version}; the file name and the version field must match.`,
    );
  }

  const found = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of body.split('\n')) {
    const marker = BLOCK_MARKER.exec(line.trim());
    if (marker) {
      const name = marker[1] ?? '';
      if (found.has(name)) throw new PromptFileError(`prompts/${key} has block "${name}" twice.`);
      current = [];
      found.set(name, current);
    } else if (current) {
      current.push(line);
    } else if (line.trim() !== '') {
      throw new PromptFileError(
        `prompts/${key} has text before its first "<!-- block: rules -->" marker; every line belongs to a block.`,
      );
    }
  }
  const unknown = [...found.keys()].filter(
    (n) => !(PREAMBLE_BLOCKS as readonly string[]).includes(n),
  );
  if (unknown.length > 0) {
    throw new PromptFileError(
      `prompts/${key} has unknown blocks ${unknown.join(', ')}; allowed are ${PREAMBLE_BLOCKS.join(', ')}.`,
    );
  }
  const blocks = {} as Record<PreambleBlock, string>;
  for (const name of PREAMBLE_BLOCKS) {
    const text = found.get(name)?.join('\n').trim();
    if (!text)
      throw new PromptFileError(`prompts/${key} is missing the "${name}" block or it is empty.`);
    blocks[name] = text;
  }
  // The slot and the pair come together (ADR 0025): a pair without a slot would let the option change nothing,
  // and a slot without a pair would reach a model as literal braces.
  const slots = PREAMBLE_BLOCKS.map((name) => blocks[name].split(SOLID_BACKING_SLOT).length - 1);
  const inRules = slots[PREAMBLE_BLOCKS.indexOf('rules')] ?? 0;
  const total = slots.reduce((a, b) => a + b, 0);
  if (fm.solid_backing && (inRules !== 1 || total !== 1)) {
    throw new PromptFileError(
      `prompts/${key} has a solid_backing pair, so its rules block must say ${SOLID_BACKING_SLOT} exactly once, ` +
        'where the chosen sentence goes, and no other block may.',
    );
  }
  if (!fm.solid_backing && total > 0) {
    throw new PromptFileError(
      `prompts/${key} says ${SOLID_BACKING_SLOT} but has no solid_backing pair in its front matter; add the pair ` +
        'or remove the slot.',
    );
  }
  return {
    key,
    version: fm.version,
    source,
    sha256: sha256(source),
    lines: {
      web: fm.web,
      subagents: fm.subagents,
      ...(fm.solid_backing ? { solidBacking: fm.solid_backing } : {}),
    },
    blocks,
  };
}

export function parsePrompt(key: string, raw: string): PromptFile {
  const source = normalise(raw);
  const { data, body } = splitFrontMatter(key, source);
  const fm = validate(key, promptFrontMatterSchema, data);
  const folder = key.split('/')[0];
  if (fm.slug !== folder || fm.version !== versionFromKey(key)) {
    throw new PromptFileError(
      `prompts/${key} says ${fm.slug} v${fm.version}; the folder must be the slug and the file v<version>.md.`,
    );
  }
  if (body === '') throw new PromptFileError(`prompts/${key} has no body after its front matter.`);
  return {
    key,
    slug: fm.slug,
    version: fm.version,
    source,
    sha256: sha256(source),
    frontMatter: fm,
    body,
    params: { duration_s: fm.duration_s, size_limit_kb: fm.size_limit_kb, viewports: fm.viewports },
  };
}

function versionFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => VERSION_FILE.test(f))
    .sort((a, b) => versionFromKey(`x/${a}`) - versionFromKey(`x/${b}`));
}

/**
 * Paths below `dir` of every version file, released or draft, without reading them. Drafts are only listed:
 * a draft that does not parse yet must not stop the tests or the server (ADR 0003).
 */
export function listVersionFiles(dir: string = PROMPTS_DIR): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
    .flatMap((folder) => versionFiles(path.join(dir, folder)).map((f) => `${folder}/${f}`));
}

export function readVersionFile(key: string, dir: string = PROMPTS_DIR): string | undefined {
  const file = path.join(dir, key);
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
}

export function readLock(dir: string = PROMPTS_DIR): LockFile {
  const file = path.join(dir, LOCK_FILE);
  if (!existsSync(file)) return emptyLock();
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new PromptFileError(`prompts/${LOCK_FILE} is not valid JSON. Restore it from git.`, {
      cause: err,
    });
  }
  const result = lockFileSchema.safeParse(data);
  if (!result.success) {
    throw new PromptFileError(
      `prompts/${LOCK_FILE} does not follow the format of ADR 0003: ${result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}. Restore it from git.`,
    );
  }
  return result.data;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, sortKeys(v)]),
    );
  }
  return value;
}

/** Sorted keys at every level, two-space indent and a final newline, so a release is a small diff (ADR 0003).
 * The rubric lock uses it too (ADR 0006). */
export function serialiseLock(lock: object): string {
  return `${JSON.stringify(sortKeys(lock), null, 2)}\n`;
}

export function writeLock(lock: LockFile, dir: string = PROMPTS_DIR): void {
  writeFileSync(path.join(dir, LOCK_FILE), serialiseLock(lock), 'utf8');
}
