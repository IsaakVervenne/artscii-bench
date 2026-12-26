/**
 * UI themes. A theme is a `data-theme` attribute on <html>; its token values and skin rules live
 * in ./themes/ scoped under that attribute, so "plain" is the base tokens with nothing on top. Adding a theme
 * means one entry here and one stylesheet imported in main.tsx.
 *
 * The choice is a per-viewer convenience, kept in this browser's localStorage and not in the server settings.
 * Storage can be blocked or cleared (private windows, site data off), so every access is guarded and the
 * plain theme is the fallback.
 */
export const THEMES = [
  { id: 'plain', label: 'Plain' },
  { id: 'panel', label: 'Control panel' },
  { id: 'wire', label: 'Wireframe grid' },
] as const;

export type ThemeId = (typeof THEMES)[number]['id'];

export const DEFAULT_THEME: ThemeId = 'plain';
export const THEME_STORAGE_KEY = 'artscii-theme';

export function isTheme(value: unknown): value is ThemeId {
  return THEMES.some((t) => t.id === value);
}

export function storedTheme(
  storage: Pick<Storage, 'getItem'> | undefined = safeStorage(),
): ThemeId {
  try {
    const value = storage?.getItem(THEME_STORAGE_KEY);
    return isTheme(value) ? value : DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME;
  }
}

export function storeTheme(
  id: ThemeId,
  storage: Pick<Storage, 'setItem'> | undefined = safeStorage(),
): void {
  try {
    storage?.setItem(THEME_STORAGE_KEY, id);
  } catch {
    // Not remembered for the next visit; the theme still applies now.
  }
}

export function applyTheme(id: ThemeId, root: HTMLElement = document.documentElement): void {
  root.dataset.theme = id;
}

/**
 * Calls `onTheme` when another tab of this app picks a theme, so every open tab follows the choice. The
 * browser fires `storage` only in the other tabs, never in the one that wrote. A cleared key means plain.
 * Returns the function that stops listening.
 */
export function watchStoredTheme(
  onTheme: (id: ThemeId) => void,
  target: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> = window,
): () => void {
  const listener = (event: Event) => {
    const { key, newValue } = event as StorageEvent;
    // key is null when the whole storage was cleared.
    if (key !== null && key !== THEME_STORAGE_KEY) return;
    onTheme(isTheme(newValue) ? newValue : DEFAULT_THEME);
  };
  target.addEventListener('storage', listener);
  return () => target.removeEventListener('storage', listener);
}

function safeStorage(): Storage | undefined {
  try {
    // Reading the property itself throws in some browsers when site data is blocked.
    return window.localStorage;
  } catch {
    return undefined;
  }
}
