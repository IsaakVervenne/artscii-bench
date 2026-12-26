import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROMPTS_DIR } from './files.ts';

/** A throwaway copy of the real prompts/ folder, so tests can edit files without touching the repo. */
export function copyPrompts(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'artscii-prompts-'));
  cpSync(PROMPTS_DIR, dir, { recursive: true });
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function editFile(dir: string, key: string, edit: (text: string) => string): void {
  const file = path.join(dir, key);
  writeFileSync(file, edit(readFileSync(file, 'utf8')), 'utf8');
}

export function readText(file: string): string {
  return readFileSync(file, 'utf8');
}
