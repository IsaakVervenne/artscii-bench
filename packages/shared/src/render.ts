// Signed render URLs: the API mints them, the render listener checks them.

/** The only sandbox an output iframe may get. Never add allow-same-origin (AGENTS.md). */
export const OUTPUT_IFRAME_SANDBOX = 'allow-scripts allow-pointer-lock';

/** Path prefix on the render origin: `/o/<id>/?exp=...&sig=...`, or `/o/<handle>/?seed=...` (ADR 0008). */
export const RENDER_PATH_PREFIX = '/o/';

/** Output ids are ULIDs (test fixtures use readable ids); this pattern only keeps ids safe inside a URL path. */
export const OUTPUT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function isOutputId(value: unknown): value is string {
  return typeof value === 'string' && OUTPUT_ID_PATTERN.test(value);
}

/**
 * A scoring handle (ADR 0008): 16 bytes of an HMAC over the session seed and the output id, as unpadded
 * base64url. It stands in for the output id in scoring mode and says nothing about time or order.
 */
export const SCORING_HANDLE_PATTERN = /^[A-Za-z0-9_-]{22}$/;

export function isScoringHandle(value: unknown): value is string {
  return typeof value === 'string' && SCORING_HANDLE_PATTERN.test(value);
}

/** API route that mints a render URL for one output. A GET: minting changes no state. */
export function renderUrlApiPath(outputId: string): string {
  return `/api/render-url/${encodeURIComponent(outputId)}`;
}

export interface RenderUrl {
  /** Absolute URL on the render origin, ready for an iframe `src`. */
  url: string;
  /** ISO 8601 UTC. After this the render listener answers 403. */
  expiresAt: string;
}

export function isRenderUrl(value: unknown): value is RenderUrl {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.url === 'string' && typeof v.expiresAt === 'string';
}
