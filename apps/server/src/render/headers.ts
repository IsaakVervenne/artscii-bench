import { OUTPUT_IFRAME_SANDBOX } from '@artscii/shared/render';

// The policy of ADR 0002, word for word. Each directive is a separate entry so a test can assert it on its
// own.
export function contentSecurityPolicy(appOrigins: readonly string[]): string {
  if (appOrigins.length === 0) throw new Error('frame-ancestors needs at least one app origin.');
  return [
    // Also sandboxes the page when its URL is opened directly, outside the app's iframe.
    `sandbox ${OUTPUT_IFRAME_SANDBOX}`,
    "default-src 'none'",
    // 'unsafe-eval' stays: many generative pieces build functions at run time.
    "script-src 'unsafe-inline' 'unsafe-eval'",
    "style-src 'unsafe-inline'",
    'img-src data: blob:',
    'media-src data: blob:',
    'font-src data: blob:',
    'worker-src data: blob:',
    "connect-src 'none'",
    "frame-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    `frame-ancestors ${appOrigins.join(' ')}`,
  ].join('; ');
}

export const PERMISSIONS_POLICY = 'camera=(), microphone=(), geolocation=(), display-capture=()';

/** Headers on every render response, including the 403 and 404 pages. */
export function renderHeaders(appOrigins: readonly string[]): Record<string, string> {
  return {
    'content-security-policy': contentSecurityPolicy(appOrigins),
    'x-content-type-options': 'nosniff',
    'x-dns-prefetch-control': 'off',
    'referrer-policy': 'no-referrer',
    'cross-origin-resource-policy': 'same-site',
    'permissions-policy': PERMISSIONS_POLICY,
    // Signed URLs are short-lived; a cached copy would outlive its signature.
    'cache-control': 'no-store',
  };
}

/**
 * Accepts `scheme://host[:port]` only. The value lands in a header, so anything else (a path, a `;`, a
 * wildcard) could widen frame-ancestors or inject a directive.
 */
export function parseOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`"${raw}" is not an origin like http://localhost:5173.`);
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.origin !== raw.replace(/\/$/, '') ||
    url.username ||
    url.password ||
    !/^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])$/i.test(url.hostname)
  ) {
    throw new Error(`"${raw}" is not an origin like http://localhost:5173 (no path, no wildcard).`);
  }
  return url.origin;
}
