import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { OUTPUT_IFRAME_SANDBOX } from '@artscii/shared/render';

// Guards the rule in AGENTS.md: no iframe in the web app may get allow-same-origin, because with it a model
// output could read the app's storage and call the API as the user. This file names the token and is the only
// one the scan skips.
const FORBIDDEN = 'allow-same-origin';
// Nor a fullscreen permission: the parent page puts the frame's wrapper in fullscreen, so a piece can
// never take the screen, or keep it, on its own. Covers the attribute in any spelling and an allow list naming
// the feature.
const FULLSCREEN_GRANT = [/allow-?full-?screen/i, /\ballow\s*=\s*\{?\s*["'`][^"'`]*fullscreen/i];
const grantsFullscreen = (text: string) => FULLSCREEN_GRANT.some((pattern) => pattern.test(text));
const THIS_FILE = path.resolve(import.meta.filename);
const WEB_ROOT = path.resolve(import.meta.dirname, '..');
const SCANNED = /\.(tsx?|jsx?|html|css)$/;

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules' || entry.name === 'dist') return [];
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return filesUnder(full);
    return SCANNED.test(entry.name) ? [full] : [];
  });
}

describe('iframe sandbox guard', () => {
  it('finds no allow-same-origin anywhere in apps/web', () => {
    const offenders = filesUnder(WEB_ROOT).filter(
      (file) => file !== THIS_FILE && readFileSync(file, 'utf8').toLowerCase().includes(FORBIDDEN),
    );
    expect(offenders.map((f) => path.relative(WEB_ROOT, f))).toEqual([]);
  });

  it('grants no iframe in apps/web a fullscreen permission', () => {
    const offenders = filesUnder(WEB_ROOT).filter(
      (file) => file !== THIS_FILE && grantsFullscreen(readFileSync(file, 'utf8')),
    );
    expect(offenders.map((f) => path.relative(WEB_ROOT, f))).toEqual([]);
  });

  it('catches a fullscreen grant in the spellings it guards against', () => {
    expect(grantsFullscreen('<iframe allowfullscreen>')).toBe(true);
    expect(grantsFullscreen('<iframe allowFullScreen />')).toBe(true);
    expect(grantsFullscreen('<iframe allow="fullscreen">')).toBe(true);
    expect(grantsFullscreen("<iframe allow={'autoplay; fullscreen'} />")).toBe(true);
    expect(grantsFullscreen('<iframe allow="" />')).toBe(false);
    expect(grantsFullscreen('stage.requestFullscreen()')).toBe(false);
  });

  it('keeps the shared sandbox value free of allow-same-origin', () => {
    expect(OUTPUT_IFRAME_SANDBOX).toBe('allow-scripts allow-pointer-lock');
    expect(OUTPUT_IFRAME_SANDBOX).not.toContain(FORBIDDEN);
  });

  it('sets every iframe sandbox in apps/web from the shared constant', () => {
    // A literal sandbox="..." would bypass the constant (and this guard's intent) on the next edit.
    const literal = /sandbox\s*=\s*["'`{]\s*["'`]/;
    const offenders = filesUnder(path.join(WEB_ROOT, 'src')).filter(
      (file) =>
        !file.endsWith('.test.ts') &&
        !file.endsWith('.test.tsx') &&
        literal.test(readFileSync(file, 'utf8')),
    );
    expect(offenders.map((f) => path.relative(WEB_ROOT, f))).toEqual([]);
  });
});
