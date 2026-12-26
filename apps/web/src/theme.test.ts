import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applyTheme,
  DEFAULT_THEME,
  isTheme,
  storedTheme,
  storeTheme,
  THEME_STORAGE_KEY,
  THEMES,
  watchStoredTheme,
  type ThemeId,
} from './theme.ts';

/** A `storage` event as another tab's write delivers it; Node has no StorageEvent class. */
function storageEvent(key: string | null, newValue: string | null): Event {
  return Object.assign(new Event('storage'), { key, newValue });
}

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
}

const blocked = {
  getItem: (): string | null => {
    throw new Error('SecurityError');
  },
  setItem: (): void => {
    throw new Error('QuotaExceededError');
  },
};

describe('theme choice', () => {
  it('defaults to plain when nothing, something unknown or nothing readable is stored', () => {
    expect(DEFAULT_THEME).toBe('plain');
    expect(storedTheme(memoryStorage())).toBe('plain');
    expect(storedTheme(memoryStorage({ [THEME_STORAGE_KEY]: 'neon' }))).toBe('plain');
    expect(storedTheme(blocked)).toBe('plain');
    expect(storedTheme(undefined)).toBe('plain');
  });

  it('reads back a stored theme', () => {
    const storage = memoryStorage();
    storeTheme('panel', storage);
    expect(storage.data.get(THEME_STORAGE_KEY)).toBe('panel');
    expect(storedTheme(storage)).toBe('panel');
  });

  it('does not throw when storage refuses the write', () => {
    expect(() => storeTheme('panel', blocked)).not.toThrow();
    expect(() => storeTheme('panel', undefined)).not.toThrow();
  });

  it('sets data-theme on the root element', () => {
    const root = { dataset: {} as DOMStringMap } as HTMLElement;
    applyTheme('panel', root);
    expect(root.dataset.theme).toBe('panel');
  });

  it('follows a theme picked in another tab, and stops when asked', () => {
    const target = new EventTarget();
    const seen: ThemeId[] = [];
    const stop = watchStoredTheme((id) => seen.push(id), target);
    target.dispatchEvent(storageEvent(THEME_STORAGE_KEY, 'wire'));
    target.dispatchEvent(storageEvent('some-other-key', 'panel'));
    target.dispatchEvent(storageEvent(THEME_STORAGE_KEY, 'neon'));
    // Clearing all of the site's storage reports key null: back to plain.
    target.dispatchEvent(storageEvent(null, null));
    stop();
    target.dispatchEvent(storageEvent(THEME_STORAGE_KEY, 'panel'));
    expect(seen).toEqual(['wire', 'plain', 'plain']);
  });

  it('only accepts listed theme ids', () => {
    expect(THEMES.map((t) => t.id)).toEqual(['plain', 'panel', 'wire']);
    expect(isTheme('panel')).toBe(true);
    expect(isTheme('PANEL')).toBe(false);
    expect(isTheme(null)).toBe(false);
  });

  // A theme skin that styled the output iframe could change how a piece renders, or hide that it is framed.
  it('keeps theme stylesheets off the output iframe', () => {
    for (const t of THEMES) {
      if (t.id === 'plain') continue;
      const source = readFileSync(
        path.resolve(import.meta.dirname, 'themes', `${t.id}.css`),
        'utf8',
      );
      // Comments may say why the iframe is left alone; rules may not name it.
      const css = source.replace(/\/\*[\s\S]*?\*\//g, '');
      expect(css).not.toMatch(/iframe/i);
      expect(css).toContain(`[data-theme='${t.id}']`);
    }
    // The layout the designed themes share, scoped away from plain.
    const wide = readFileSync(
      path.resolve(import.meta.dirname, 'themes', 'wide.css'),
      'utf8',
    ).replace(/\/\*[\s\S]*?\*\//g, '');
    expect(wide).not.toMatch(/iframe/i);
    // Named themes, not :not(plain): a page without the attribute must not get the wide layout either.
    const scope = `:root:is(${THEMES.filter((t) => t.id !== 'plain')
      .map((t) => `[data-theme='${t.id}']`)
      .join(', ')})`;
    for (const rule of wide.matchAll(/([^{}]+)\{[^{}]*\}/g)) {
      for (const selector of topLevelSelectors(rule[1]!)) {
        expect(selector.replace(/\s+/g, ' ')).toMatch(new RegExp(`^${escapeRegExp(scope)}( |$)`));
      }
    }
  });
});

/** The selectors of a selector list, split at the commas outside parentheses. */
function topLevelSelectors(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of list) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      out.push(current.trim());
      current = '';
    } else current += ch;
  }
  out.push(current.trim());
  return out.filter((s) => s.length > 0);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
