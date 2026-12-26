type Env = Record<string, string | undefined>;

/** 2 MiB: far above any prompt's size limit (the largest asks for 150 KB), far below a slow render. */
export const DEFAULT_OUTPUT_MAX_BYTES = 2 * 1024 * 1024;
const MIN_OUTPUT_MAX_BYTES = 1024;
const MAX_OUTPUT_MAX_BYTES = 64 * 1024 * 1024;

export interface OutputConfig {
  /**
   * The largest output HTML ArtSCII stores or renders. The render listener reads tags with a tokenizer whose
   * cost grows with the square of the file size on crafted input, so an unbounded file could stall it.
   */
  maxBytes: number;
}

export function loadOutputConfig(env: Env = process.env): OutputConfig {
  const raw = env.OUTPUT_MAX_BYTES?.trim();
  if (!raw) return { maxBytes: DEFAULT_OUTPUT_MAX_BYTES };
  const maxBytes = Number(raw);
  if (
    !Number.isInteger(maxBytes) ||
    maxBytes < MIN_OUTPUT_MAX_BYTES ||
    maxBytes > MAX_OUTPUT_MAX_BYTES
  ) {
    throw new Error(
      `OUTPUT_MAX_BYTES must be a whole number of bytes between ${MIN_OUTPUT_MAX_BYTES} and ` +
        `${MAX_OUTPUT_MAX_BYTES}, got "${raw}". Fix it in .env.`,
    );
  }
  return { maxBytes };
}

/** "1.5 MB" style, for messages; 1 MB = 1024 * 1024 bytes, as the default is written. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, '')} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`;
}

/** The refusal for an output over the cap: the sizes, and what to change if the piece is genuine. */
export function tooLargeMessage(bytes: number, maxBytes: number): string {
  return (
    `The HTML is ${formatBytes(bytes)}; ArtSCII stores and renders outputs up to ${formatBytes(maxBytes)}. ` +
    'Check that you pasted one piece, not a whole conversation. If the piece really is this large, raise ' +
    'OUTPUT_MAX_BYTES in .env and restart the server.'
  );
}
