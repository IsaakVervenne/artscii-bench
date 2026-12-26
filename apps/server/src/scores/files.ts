import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  rubricLabel,
  rubricLockFileSchema,
  rubricSchema,
  type Rubric,
  type RubricLockFile,
} from '@artscii/shared/scores';
import { REPO_ROOT } from '../config.ts';
// One hash and one lock serialisation for prompts and rubrics, so both locks behave the same (ADR 0006).
import { normalise, serialiseLock, sha256 } from '../prompts/files.ts';

export const RUBRICS_DIR = path.join(REPO_ROOT, 'rubrics');
export const RUBRIC_LOCK_FILE = 'lock.json';

const VERSION_FILE = /^v([1-9]\d*)\.yaml$/;

/** A rubric file that failed to parse or validate, with a message that names it. */
export class RubricFileError extends Error {
  override name = 'RubricFileError';
}

export interface RubricFile {
  /** File name below `rubrics/`: `v1.yaml`. */
  key: string;
  version: number;
  /** The whole file, normalised; what the database stores and what is hashed. */
  source: string;
  sha256: string;
  rubric: Rubric;
}

export function rubricFileName(version: number): string {
  return `${rubricLabel(version)}.yaml`;
}

export function parseRubric(key: string, raw: string): RubricFile {
  const match = VERSION_FILE.exec(key);
  if (!match) throw new RubricFileError(`rubrics/${key}: rubric files are named v<N>.yaml.`);
  const source = normalise(raw);
  let data: unknown;
  try {
    data = parseYaml(source);
  } catch (err) {
    throw new RubricFileError(
      `rubrics/${key} is not valid YAML: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  const result = rubricSchema.safeParse(data);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `${i.path.length ? i.path.join('.') : '(file)'}: ${i.message}`)
      .join('; ');
    throw new RubricFileError(`rubrics/${key} is not a valid rubric. ${issues}`);
  }
  if (result.data.version !== Number(match[1])) {
    throw new RubricFileError(
      `rubrics/${key} says version ${result.data.version}; the file name and the version field must match.`,
    );
  }
  return { key, version: result.data.version, source, sha256: sha256(source), rubric: result.data };
}

/** File names of every rubric version, released or draft, in version order, without reading them. */
export function listRubricFiles(dir: string = RUBRICS_DIR): string[] {
  return readdirSync(dir)
    .filter((f) => VERSION_FILE.test(f))
    .sort((a, b) => Number(VERSION_FILE.exec(a)![1]) - Number(VERSION_FILE.exec(b)![1]));
}

export function readRubricFile(key: string, dir: string = RUBRICS_DIR): string | undefined {
  const file = path.join(dir, key);
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
}

export function emptyRubricLock(): RubricLockFile {
  return { format: 1, rubrics: {} };
}

export function readRubricLock(dir: string = RUBRICS_DIR): RubricLockFile {
  const file = path.join(dir, RUBRIC_LOCK_FILE);
  if (!existsSync(file)) return emptyRubricLock();
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new RubricFileError(
      `rubrics/${RUBRIC_LOCK_FILE} is not valid JSON. Restore it from git.`,
      {
        cause: err,
      },
    );
  }
  const result = rubricLockFileSchema.safeParse(data);
  if (!result.success) {
    throw new RubricFileError(
      `rubrics/${RUBRIC_LOCK_FILE} does not follow the format of ADR 0006: ${result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}. Restore it from git.`,
    );
  }
  return result.data;
}

export function serialiseRubricLock(lock: RubricLockFile): string {
  return serialiseLock(lock);
}

export function writeRubricLock(lock: RubricLockFile, dir: string = RUBRICS_DIR): void {
  writeFileSync(path.join(dir, RUBRIC_LOCK_FILE), serialiseRubricLock(lock), 'utf8');
}
