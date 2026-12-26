import { useEffect, useState } from 'react';
import {
  applyTheme,
  storeTheme,
  storedTheme,
  THEMES,
  isTheme,
  watchStoredTheme,
  type ThemeId,
} from '../theme.ts';

/**
 * The theme switch in the header. main.tsx applies the stored theme before the first render; a theme picked
 * in another tab is followed here too.
 */
export function ThemePicker() {
  const [theme, setTheme] = useState<ThemeId>(() => storedTheme());
  useEffect(
    () =>
      watchStoredTheme((next) => {
        setTheme(next);
        applyTheme(next);
      }),
    [],
  );
  return (
    <label className="theme-picker">
      <span className="theme-picker__label">Theme</span>
      <select
        value={theme}
        onChange={(e) => {
          const next = e.target.value;
          if (!isTheme(next)) return;
          setTheme(next);
          applyTheme(next);
          storeTheme(next);
        }}
      >
        {THEMES.map((t) => (
          <option key={t.id} value={t.id}>
            {t.label}
          </option>
        ))}
      </select>
    </label>
  );
}
