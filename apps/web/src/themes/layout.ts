import { useSyncExternalStore } from 'react';
import type { SettingGroup } from '@artscii/shared/settings';

/**
 * Whether a form should render its groups as two columns: a designed theme on a screen of at
 * least 1400 px. Two independent columns, each stacking its own cards, cannot be done in CSS alone without
 * masonry, so the page renders the column wrappers itself; ./wide.css lays them out. Plain, and every theme
 * on a narrower screen, keeps the groups in their own order in one column, so reading and tab order match
 * what is on screen in both layouts.
 */

export const TWO_COLUMN_MEDIA = '(min-width: 1400px)';

/** Themes that lay forms out in two columns on a wide screen: every theme except plain. */
export function hasWideLayout(theme: string | undefined): boolean {
  return theme !== undefined && theme !== 'plain';
}

function snapshot(): boolean {
  return (
    hasWideLayout(document.documentElement.dataset.theme) &&
    window.matchMedia(TWO_COLUMN_MEDIA).matches
  );
}

function subscribe(onChange: () => void): () => void {
  const media = window.matchMedia(TWO_COLUMN_MEDIA);
  media.addEventListener('change', onChange);
  const themes = new MutationObserver(onChange);
  themes.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return () => {
    media.removeEventListener('change', onChange);
    themes.disconnect();
  };
}

export function useTwoColumnForms(): boolean {
  return useSyncExternalStore(subscribe, snapshot, () => false);
}

function subscribeTheme(onChange: () => void): () => void {
  const themes = new MutationObserver(onChange);
  themes.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return () => themes.disconnect();
}

/**
 * Whether a designed theme is on. Markup that only a designed theme needs (an id in its own element, a no-break
 * space) renders only then, so plain gets the same text and elements as before themes and stays pixel for pixel
 * the same.
 */
export function useDesignedTheme(): boolean {
  return useSyncExternalStore(
    subscribeTheme,
    () => hasWideLayout(document.documentElement.dataset.theme),
    () => false,
  );
}

/**
 * The settings groups per column on a wide screen. Measured on the three target
 * sizes: Judges is by far the tallest card, so it shares its column with two short-to-middle ones and the right
 * column takes the five shorter cards. Alternating the groups left Judges, Limits and Timeouts on one side and
 * a gap of a whole column beside them on 2560. Runs and Hosts stay side by side at the top. A new group must
 * be placed here; ./layout.test.ts fails until it is.
 */
export const SETTINGS_COLUMNS: readonly [readonly SettingGroup[], readonly SettingGroup[]] = [
  ['runs', 'judges', 'timeouts'],
  ['hosts', 'headline', 'limits', 'loop', 'calibration'],
];
