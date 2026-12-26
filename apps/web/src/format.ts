/** "4.2 KB": the size of an output, in the units the server's size messages use (1 KB = 1024 bytes). */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, '')} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`;
}

/** "2026-11-26 17:05" in the viewer's time zone. */
export function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function shortHash(sha256: string): string {
  return sha256.slice(0, 12);
}

/**
 * "agentic, web on, subagents off", plus "solid backing off" when the run's preamble has that rule. A run
 * whose preamble has no such rule (null) gets no part, since its prompt said nothing either way.
 */
export function flagsText(
  mode: string,
  webAllowed: boolean,
  subagentsAllowed: boolean,
  solidBackingAllowed: boolean | null = null,
): string {
  const base = `${mode}, web ${webAllowed ? 'on' : 'off'}, subagents ${subagentsAllowed ? 'on' : 'off'}`;
  return solidBackingAllowed === null
    ? base
    : `${base}, solid backing ${solidBackingAllowed ? 'on' : 'off'}`;
}

/** The output page's "Solid backing" field: what the prompt told the model, or that it told it nothing. */
export function solidBackingText(solidBackingAllowed: boolean | null): string {
  if (solidBackingAllowed === null) return "not asked: this prompt's preamble has no such rule";
  return solidBackingAllowed ? 'allowed by the prompt' : 'forbidden by the prompt';
}
