import { useEffect, useState } from 'react';
import { AxisBottom, AxisLeft } from '@visx/axis';
import { scaleBand, scaleLinear } from '@visx/scale';
import {
  cellKey,
  targetEffortSuffix,
  type ResultsCell,
  type ResultsTarget,
} from '@artscii/shared/results';
import { resultsViewHref, type ResultsCellRef, type ResultsFilter } from '../../routes.ts';
import { formatMean, seriesColor } from './format.ts';

export interface ResultsChartProps {
  filter: ResultsFilter;
  prompts: string[];
  /** Targets with data under the filter, in the order of the API's stable target list. */
  targets: ResultsTarget[];
  /** Index of each target in the API's full target list: its colour slot. */
  slotOf: ReadonlyMap<string, number>;
  cells: ReadonlyMap<string, ResultsCell>;
  selected: ResultsCellRef | null;
  /** Width the chart takes at least, in px; the bars keep their size and the groups spread out. */
  minWidth?: number;
}

const HEIGHT = 300;
const MARGIN = { top: 16, right: 16, bottom: 40, left: 44 };
const BAR_WIDTH = 28;
const BAR_GAP = 2;
const GROUP_GAP = 40;
/** The axis labels' size: the UI's 12 px minimum; 11 px failed it in Plain. */
const TICK_FONT_PX = 12;
export const MIN_CHART_WIDTH = 560;
const RADIUS = 4;
// An unscored cell has no bar; this stub at the baseline keeps it visible and clickable.
const STUB_HEIGHT = 3;

/**
 * The width a chart should fill inside `element`: its content width when the theme asks for a chart that
 * runs the width of its card (`--results-chart-fill: 1` on the element), otherwise null and the chart keeps
 * its own width. Follows resizes and theme changes.
 */
export function useChartFillWidth(element: HTMLElement | null): number | null {
  const [width, setWidth] = useState<number | null>(null);
  useEffect(() => {
    if (!element) return;
    const measure = () => {
      const style = getComputedStyle(element);
      if (style.getPropertyValue('--results-chart-fill').trim() !== '1') {
        setWidth(null);
        return;
      }
      const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      setWidth(Math.floor(element.clientWidth - padding));
    };
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(element);
    // A theme switch can leave the width as it was while the custom property changes.
    const theme = new MutationObserver(measure);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => {
      resize.disconnect();
      theme.disconnect();
    };
  }, [element]);
  return width;
}

/** A bar with rounded top corners, anchored to the baseline. */
function barPath(x: number, y: number, w: number, h: number): string {
  const r = Math.min(RADIUS, w / 2, h);
  return [
    `M${x},${y + h}`,
    `V${y + r}`,
    `Q${x},${y} ${x + r},${y}`,
    `H${x + w - r}`,
    `Q${x + w},${y} ${x + w},${y + r}`,
    `V${y + h}`,
    'Z',
  ].join('');
}

export function barLabel(prompt: string, target: ResultsTarget, cell: ResultsCell): string {
  const outputs = `${cell.outputs.length} output${cell.outputs.length === 1 ? '' : 's'}`;
  const name = `${target.label}${targetEffortSuffix(target)}`;
  if (cell.mean === null) return `${prompt}, ${name}: not scored yet, ${outputs}`;
  return `${prompt}, ${name}: mean ${formatMean(cell.mean)}, n ${cell.n} of ${outputs}`;
}

/**
 * The user's mean overall score per prompt version, one bar per target. Every bar is a link to the list of
 * outputs behind it, so it works with the keyboard and opens in a new tab like any other link.
 */
export function ResultsChart({
  filter,
  prompts,
  targets,
  slotOf,
  cells,
  selected,
  minWidth = MIN_CHART_WIDTH,
}: ResultsChartProps) {
  const groupWidth = targets.length * (BAR_WIDTH + BAR_GAP) - BAR_GAP;
  const plotWidth = Math.max(
    Math.max(minWidth, MIN_CHART_WIDTH) - MARGIN.left - MARGIN.right,
    prompts.length * (groupWidth + GROUP_GAP),
  );
  const width = plotWidth + MARGIN.left + MARGIN.right;
  const plotHeight = HEIGHT - MARGIN.top - MARGIN.bottom;

  const x = scaleBand<string>({
    domain: prompts,
    range: [0, plotWidth],
    paddingInner: 0,
    paddingOuter: 0,
  });
  const y = scaleLinear<number>({ domain: [0, 100], range: [plotHeight, 0] });
  const ticks = [0, 25, 50, 75, 100];

  return (
    <svg
      className="results-chart"
      viewBox={`0 0 ${width} ${HEIGHT}`}
      width={width}
      height={HEIGHT}
      role="group"
      aria-label="Mean human overall score per prompt version and target, 0 to 100"
    >
      <g transform={`translate(${MARGIN.left},${MARGIN.top})`}>
        {ticks.map((t) => (
          <line key={t} className="results-chart__grid" x1={0} x2={plotWidth} y1={y(t)} y2={y(t)} />
        ))}
        {prompts.map((prompt) => {
          const groupX = (x(prompt) ?? 0) + (x.bandwidth() - groupWidth) / 2;
          return (
            <g key={prompt} transform={`translate(${groupX},0)`}>
              {targets.map((target, i) => {
                const cell = cells.get(cellKey(prompt, target.id));
                if (!cell) return null;
                const barX = i * (BAR_WIDTH + BAR_GAP);
                const top = cell.mean === null ? plotHeight - STUB_HEIGHT : y(cell.mean);
                const height = Math.max(plotHeight - top, STUB_HEIGHT);
                const isSelected = selected?.prompt === prompt && selected.targetId === target.id;
                const label = barLabel(prompt, target, cell);
                return (
                  <a
                    key={target.id}
                    href={resultsViewHref(filter, { prompt, targetId: target.id })}
                    aria-label={`${label}. Show the outputs.`}
                    className={
                      isSelected
                        ? 'results-chart__bar results-chart__bar--selected'
                        : 'results-chart__bar'
                    }
                  >
                    <title>{label}</title>
                    {/* A hit area the full height of the plot: bigger than a short bar. */}
                    <rect
                      className="results-chart__hit"
                      x={barX}
                      y={0}
                      width={BAR_WIDTH}
                      height={plotHeight}
                    />
                    <path
                      className={
                        cell.mean === null
                          ? 'results-chart__mark results-chart__mark--unscored'
                          : 'results-chart__mark'
                      }
                      d={barPath(barX, plotHeight - height, BAR_WIDTH, height)}
                      style={{ fill: seriesColor(slotOf.get(target.id) ?? -1) }}
                    />
                  </a>
                );
              })}
            </g>
          );
        })}
        <AxisLeft
          scale={y}
          tickValues={ticks}
          axisClassName="results-chart__axis"
          hideAxisLine
          hideTicks
          tickLabelProps={{ fontSize: TICK_FONT_PX, textAnchor: 'end', dx: -4, dy: '0.33em' }}
        />
        <AxisBottom
          scale={x}
          top={plotHeight}
          axisClassName="results-chart__axis"
          hideTicks
          tickLabelProps={{ fontSize: TICK_FONT_PX, textAnchor: 'middle' }}
        />
      </g>
    </svg>
  );
}
