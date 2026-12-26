/** Categorical colour slots defined in ResultsPage.css, light and dark. */
export const SERIES_SLOTS = 8;

/**
 * The fill of a target's bars. Colours follow the target's place in the API's full target list, not its rank
 * under the filter, so a filter never repaints a target. A ninth target gets the neutral "other" colour
 * instead of a generated hue; the legend, the tooltip and the table still name it.
 */
export function seriesColor(slot: number): string {
  return slot >= 0 && slot < SERIES_SLOTS
    ? `var(--results-series-${slot + 1})`
    : 'var(--results-series-other)';
}

/** "75.0": one decimal always, so a column of means lines up. */
export function formatMean(mean: number): string {
  return mean.toFixed(1);
}
