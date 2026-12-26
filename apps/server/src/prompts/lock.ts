import {
  PREAMBLES_DIR,
  parsePreambleLockKey,
  parseVersionLabel,
  preambleLockKey,
  versionLabel,
  versionPath,
  type LockFile,
  type PreambleLockEntry,
  type PromptLockEntry,
} from '@artscii/shared/prompts';
import { composedHashes } from './compose.ts';
import {
  LOCK_FILE,
  PROMPTS_DIR,
  PromptFileError,
  parsePreamble,
  parsePrompt,
  readLock,
  readVersionFile,
  writeLock,
  type PreambleFile,
  type PromptFile,
} from './files.ts';

/** The one sentence every "released file changed" message ends with. */
export const ADD_A_NEW_VERSION =
  'Released versions are frozen: revert the edit and put the change in a new version file ' +
  '(v<N+1>.md), then release that with `npm run prompts:release`.';

const NEW_PREAMBLE_VERSION =
  'Composition rules belong to the preamble version (ADR 0003): restore the composer and the preamble, ' +
  'or put the change in a new preamble version and new prompt versions that use it.';

export interface ReleasedPreamble {
  file: PreambleFile;
  entry: PreambleLockEntry;
}

export interface ReleasedPrompt {
  file: PromptFile;
  entry: PromptLockEntry;
}

export interface Released {
  /** By version. Only files that passed every check. */
  preambles: Map<number, ReleasedPreamble>;
  /** In lock order (sorted by label). Only files that passed every check. */
  prompts: ReleasedPrompt[];
}

export interface Verification {
  /** One message per problem, each naming the file; empty when the released files are as released. */
  problems: string[];
  released: Released;
}

function load<T>(
  key: string,
  dir: string,
  parse: (key: string, raw: string) => T,
  problems: string[],
) {
  const raw = readVersionFile(key, dir);
  if (raw === undefined) {
    problems.push(
      `prompts/${key} is released in ${LOCK_FILE} but the file is gone. Restore it from git; results point at it.`,
    );
    return undefined;
  }
  try {
    return parse(key, raw);
  } catch (err) {
    if (!(err instanceof PromptFileError)) throw err;
    problems.push(`${err.message} The file is released. ${ADD_A_NEW_VERSION}`);
    return undefined;
  }
}

/**
 * Checks every released file against `lock` (ADR 0003, test conditions 1 to 4; condition 5, the format, is
 * `readLock`'s job). Reads only released files, so a draft never fails it.
 */
export function verifyLock(lock: LockFile, dir: string = PROMPTS_DIR): Verification {
  const problems: string[] = [];
  const released: Released = { preambles: new Map(), prompts: [] };

  for (const [lockKey, entry] of Object.entries(lock.preambles).sort(([a], [b]) =>
    a < b ? -1 : 1,
  )) {
    const version = parsePreambleLockKey(lockKey) ?? 0;
    const key = versionPath(PREAMBLES_DIR, version);
    const file = load(key, dir, parsePreamble, problems);
    if (!file) continue;
    if (file.sha256 !== entry.sha256) {
      problems.push(
        `prompts/${key} no longer matches its hash in ${LOCK_FILE}. ${ADD_A_NEW_VERSION}`,
      );
      continue;
    }
    released.preambles.set(version, { file, entry });
  }

  for (const [label, entry] of Object.entries(lock.prompts).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const parsed = parseVersionLabel(label);
    if (!parsed) continue; // the lock schema already refuses such a key
    const key = versionPath(parsed.slug, parsed.version);
    // parsePrompt refuses front matter whose slug or version disagrees with the path (condition 2).
    const file = load(key, dir, parsePrompt, problems);
    if (!file) continue;
    if (file.sha256 !== entry.sha256) {
      problems.push(
        `prompts/${key} no longer matches its hash in ${LOCK_FILE}. ${ADD_A_NEW_VERSION}`,
      );
      continue;
    }
    if (file.frontMatter.preamble !== entry.preamble) {
      problems.push(
        `prompts/${key} uses preamble ${file.frontMatter.preamble}, but ${LOCK_FILE} says ${label} uses ` +
          `preamble ${entry.preamble}. Restore ${LOCK_FILE} from git.`,
      );
      continue;
    }
    if (!lock.preambles[preambleLockKey(entry.preamble)]) {
      problems.push(
        `${label} is released on preamble v${entry.preamble}, which is not in ${LOCK_FILE}. Restore ${LOCK_FILE} from git.`,
      );
      continue;
    }
    const preamble = released.preambles.get(entry.preamble);
    if (!preamble) continue; // its own problem is already reported
    const actual = composedHashes(preamble.file, file);
    const locked: Record<string, string | undefined> = entry.composed;
    // A missing key counts as changed too: an entry must hold exactly the combinations its preamble has.
    const changed = [...new Set([...Object.keys(actual), ...Object.keys(locked)])]
      .sort()
      .filter((c) => actual[c] !== locked[c]);
    if (changed.length > 0) {
      problems.push(
        `Composing ${label} (${changed.join(', ')}) no longer gives the hash in ${LOCK_FILE}. ${NEW_PREAMBLE_VERSION}`,
      );
      continue;
    }
    released.prompts.push({ file, entry });
  }

  return { problems, released };
}

export interface ReleaseResult {
  label: string;
  key: string;
  sha256: string;
  releasedAt: string;
  /** The preamble released together with this prompt, when it was not released yet. */
  preambleReleased?: string;
}

/**
 * Adds one prompt version to the lock (ADR 0003). Refuses an entry that exists and a file that does not
 * validate. A preamble that is not released yet is released with it.
 */
export function releaseVersion(
  label: string,
  dir: string = PROMPTS_DIR,
  now: Date = new Date(),
): ReleaseResult {
  const parsed = parseVersionLabel(label);
  if (!parsed) {
    throw new PromptFileError(
      `"${label}" is not a prompt version; write <slug>@v<N>, e.g. tulip-bloom@v2.`,
    );
  }
  if (parsed.slug === PREAMBLES_DIR) {
    throw new PromptFileError(
      'A preamble is released together with the first prompt version that uses it; release that prompt.',
    );
  }
  const lock = readLock(dir);
  if (lock.prompts[label]) {
    throw new PromptFileError(
      `${label} was already released on ${lock.prompts[label].releasedAt}; a lock entry is never overwritten. ` +
        'To change the text, add a new version file and release that.',
    );
  }
  const key = versionPath(parsed.slug, parsed.version);
  const raw = readVersionFile(key, dir);
  if (raw === undefined) throw new PromptFileError(`prompts/${key} does not exist.`);
  // Parsing validates the file, so a broken file never gets frozen.
  const prompt = parsePrompt(key, raw);

  const at = now.toISOString();
  const next: LockFile = {
    ...lock,
    preambles: { ...lock.preambles },
    prompts: { ...lock.prompts },
  };
  const preambleVersion = prompt.frontMatter.preamble;
  const preambleKey = versionPath(PREAMBLES_DIR, preambleVersion);
  const preambleRaw = readVersionFile(preambleKey, dir);
  if (preambleRaw === undefined) {
    throw new PromptFileError(`prompts/${key} uses prompts/${preambleKey}, which does not exist.`);
  }
  const preamble = parsePreamble(preambleKey, preambleRaw);
  const preambleEntry = lock.preambles[preambleLockKey(preambleVersion)];
  let preambleReleased: string | undefined;
  if (!preambleEntry) {
    next.preambles[preambleLockKey(preambleVersion)] = { sha256: preamble.sha256, releasedAt: at };
    preambleReleased = preambleKey;
  } else if (preambleEntry.sha256 !== preamble.sha256) {
    throw new PromptFileError(
      `prompts/${preambleKey} no longer matches its hash in ${LOCK_FILE}. ${ADD_A_NEW_VERSION}`,
    );
  }

  const entry: PromptLockEntry = {
    sha256: prompt.sha256,
    releasedAt: at,
    preamble: preambleVersion,
    composed: composedHashes(preamble, prompt),
  };
  next.prompts[versionLabel(prompt.slug, prompt.version)] = entry;
  writeLock(next, dir);
  return {
    label,
    key,
    sha256: entry.sha256,
    releasedAt: at,
    ...(preambleReleased ? { preambleReleased } : {}),
  };
}
