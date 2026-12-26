import type { ReactNode } from 'react';
import { useDesignedTheme } from '../themes/layout.ts';

/** A no-break space. */
export const NBSP = '\u00a0';

/**
 * A model, prompt, host, instance or thread id in running text. The designed themes make it an inline block
 * (themes/wide.css), so an id that fits on a line moves to the next line whole instead of breaking at a hyphen
 * ("claude-" / "opus-5-5"); only an id longer than the line still breaks inside. Plain gets the bare text, as
 * before themes.
 */
export function Id({ children }: { children: ReactNode }) {
  return useDesignedTheme() ? <span className="id-text">{children}</span> : <>{children}</>;
}

/**
 * The space that joins a number to its unit or a target to its " · " separator: a no-break space in a designed
 * theme, so a narrow column never strands a unit or starts a line with the dot; an ordinary space in plain.
 */
export function useJoinSpace(): string {
  return useDesignedTheme() ? NBSP : ' ';
}
