const SHADES = ['░', '▒', '▓'];

/** A small deterministic generator, so the mosaic looks the same on every load and in every screenshot. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

interface Cell {
  key: string;
  col: number;
  row: number;
  grey: number;
  glyph: string | null;
}

/**
 * A pixel mosaic of grey blocks and shade glyphs that thins out away from one corner, like a dithered image
 * edge. Computed once at module load: it never changes.
 */
function mosaic(cols: number, rows: number, seed: number): Cell[] {
  const rand = rng(seed);
  const cells: Cell[] = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      // Distance from the anchored corner (col 0, row 0), 0..1.
      const d = Math.hypot(col / cols, row / rows) / Math.SQRT2;
      const r = rand();
      if (r > 1.05 - d * 1.35 && d > 0.12) continue;
      const fade = 1 - d;
      const grey = Math.round(10 + fade * fade * (rand() < 0.15 ? 120 : 60) + rand() * 14);
      const glyph = rand() < 0.28 ? SHADES[Math.floor(rand() * SHADES.length)]! : null;
      cells.push({ key: `${col}-${row}`, col, row, grey, glyph });
    }
  }
  return cells;
}

const CORNERS = [
  { name: 'tr', cells: mosaic(7, 9, 7) },
  { name: 'bl', cells: mosaic(6, 8, 23) },
];

/**
 * Margin decoration of the wireframe theme. Every theme renders it; the theme CSS decides whether it shows
 * (plain and control panel hide it). Hidden from assistive tech and never in the way of a click.
 */
export function ThemeDecor() {
  return (
    <div className="theme-decor" aria-hidden="true">
      {CORNERS.map((corner) => (
        <div key={corner.name} className={`theme-mosaic theme-mosaic--${corner.name}`}>
          {corner.cells.map((c) => (
            <span
              key={c.key}
              className={
                c.glyph ? 'theme-mosaic__cell theme-mosaic__cell--glyph' : 'theme-mosaic__cell'
              }
              style={{ gridColumn: c.col + 1, gridRow: c.row + 1, ['--g' as string]: `${c.grey}` }}
            >
              {c.glyph}
            </span>
          ))}
        </div>
      ))}
    </div>
  );
}
