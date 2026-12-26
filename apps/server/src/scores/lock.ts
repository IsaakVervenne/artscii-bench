import { parseRubricLabel, rubricLabel, type RubricLockFile } from '@artscii/shared/scores';
import {
  RUBRIC_LOCK_FILE,
  RUBRICS_DIR,
  RubricFileError,
  parseRubric,
  readRubricFile,
  readRubricLock,
  rubricFileName,
  writeRubricLock,
  type RubricFile,
} from './files.ts';

/** The sentence every "released rubric changed" message ends with. */
export const ADD_A_NEW_RUBRIC_VERSION =
  'Released rubrics are frozen: revert the edit and put the change in a new file (v<N+1>.yaml), then ' +
  'release that with `npm run rubrics:release`.';

export interface ReleasedRubric {
  file: RubricFile;
  releasedAt: string;
}

export interface RubricVerification {
  /** One message per problem, each naming the file; empty when every released rubric is as released. */
  problems: string[];
  /** In version order. Only files that passed every check. */
  released: ReleasedRubric[];
}

/** Checks every released rubric against `lock`. Reads only released files, so a draft never fails it. */
export function verifyRubricLock(
  lock: RubricLockFile,
  dir: string = RUBRICS_DIR,
): RubricVerification {
  const problems: string[] = [];
  const released: ReleasedRubric[] = [];
  const entries = Object.entries(lock.rubrics)
    .map(([label, entry]) => ({ version: parseRubricLabel(label) ?? 0, entry }))
    .sort((a, b) => a.version - b.version);

  for (const { version, entry } of entries) {
    const key = rubricFileName(version);
    const raw = readRubricFile(key, dir);
    if (raw === undefined) {
      problems.push(
        `rubrics/${key} is released in ${RUBRIC_LOCK_FILE} but the file is gone. Restore it from git; scores point at it.`,
      );
      continue;
    }
    let file: RubricFile;
    try {
      file = parseRubric(key, raw);
    } catch (err) {
      if (!(err instanceof RubricFileError)) throw err;
      problems.push(`${err.message} The file is released. ${ADD_A_NEW_RUBRIC_VERSION}`);
      continue;
    }
    if (file.sha256 !== entry.sha256) {
      problems.push(
        `rubrics/${key} no longer matches its hash in ${RUBRIC_LOCK_FILE}. ${ADD_A_NEW_RUBRIC_VERSION}`,
      );
      continue;
    }
    released.push({ file, releasedAt: entry.releasedAt });
  }
  return { problems, released };
}

export interface RubricReleaseResult {
  label: string;
  key: string;
  sha256: string;
  releasedAt: string;
}

/** Adds one rubric version to the lock. Refuses an existing entry and a file that does not validate. */
export function releaseRubric(
  label: string,
  dir: string = RUBRICS_DIR,
  now: Date = new Date(),
): RubricReleaseResult {
  const version = parseRubricLabel(label);
  if (version === undefined) {
    throw new RubricFileError(`"${label}" is not a rubric version; write v<N>, e.g. v2.`);
  }
  const lock = readRubricLock(dir);
  const existing = lock.rubrics[rubricLabel(version)];
  if (existing) {
    throw new RubricFileError(
      `Rubric ${label} was already released on ${existing.releasedAt}; a lock entry is never overwritten. ` +
        'To change it, add a new version file and release that.',
    );
  }
  const key = rubricFileName(version);
  const raw = readRubricFile(key, dir);
  if (raw === undefined) throw new RubricFileError(`rubrics/${key} does not exist.`);
  // Parsing validates the file, so a broken rubric never gets frozen.
  const file = parseRubric(key, raw);
  const releasedAt = now.toISOString();
  writeRubricLock(
    { ...lock, rubrics: { ...lock.rubrics, [label]: { sha256: file.sha256, releasedAt } } },
    dir,
  );
  return { label, key, sha256: file.sha256, releasedAt };
}
