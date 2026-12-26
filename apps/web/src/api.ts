import { STATE_CHANGE_HEADERS } from '@artscii/shared/security';
import { UNAUTHORIZED_EVENT } from './pages/sign-in/session.ts';

export interface ApiResult {
  status: number;
  ok: boolean;
  body: unknown;
}

async function readBody(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** A 401 means the session ended (signed out elsewhere, revoked, expired): the app shows the sign-in page. */
function noticeUnauthorized(res: Response): void {
  if (res.status === 401) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
}

export async function getJson(path: string, signal?: AbortSignal): Promise<ApiResult> {
  const res = await fetch(path, { signal: signal ?? null });
  noticeUnauthorized(res);
  return { status: res.status, ok: res.ok, body: await readBody(res) };
}

/** Every state-changing request carries the header the server's guard requires (AGENTS.md). */
export async function postJson(path: string, payload: unknown): Promise<ApiResult> {
  return sendJson('POST', path, payload);
}

export async function putJson(path: string, payload: unknown): Promise<ApiResult> {
  return sendJson('PUT', path, payload);
}

export async function deleteJson(path: string): Promise<ApiResult> {
  return sendJson('DELETE', path, undefined);
}

async function sendJson(
  method: 'POST' | 'PUT' | 'DELETE',
  path: string,
  payload: unknown,
): Promise<ApiResult> {
  // A DELETE has no body, and Fastify refuses an empty body sent as application/json.
  const res = await fetch(path, {
    method,
    headers:
      payload === undefined
        ? { ...STATE_CHANGE_HEADERS }
        : { 'content-type': 'application/json', ...STATE_CHANGE_HEADERS },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
  noticeUnauthorized(res);
  return { status: res.status, ok: res.ok, body: await readBody(res) };
}

/**
 * The server's sentence when it sent one (`error` from ArtSCII, `message` from Fastify), else a fallback.
 *
 * Fastify's own bodies carry `statusCode`; ArtSCII's carry only `error`. A Fastify 5xx without a `code` is a bug
 * in a route (a plain thrown Error): its `error` is just "Internal Server Error" and its `message` an internal
 * detail such as "Cannot read properties of undefined", so neither tells the user what to do. It gets the
 * page's fallback, the status and a pointer to the server log instead.
 */
export function errorText(result: ApiResult, fallback: string): string {
  const body = result.body;
  if (typeof body === 'object' && body !== null) {
    const { error, message, code, statusCode } = body as Record<string, unknown>;
    // Fastify's own errors put the reason in `message`; `error` is only the status text ("Bad Request").
    const hasCode = typeof code === 'string';
    const fromFastify = hasCode || typeof statusCode === 'number';
    if (hasCode && result.status === 413) {
      return 'The answer is too large to send. Paste only the HTML, or raise OUTPUT_MAX_BYTES in .env.';
    }
    if (fromFastify && !hasCode && result.status >= 500)
      return serverFailed(fallback, result.status);
    if (!fromFastify && typeof error === 'string') return error;
    if (typeof message === 'string') return message;
  }
  return `${fallback} (HTTP ${result.status})`;
}

function serverFailed(fallback: string, status: number): string {
  return `${fallback} If it fails again, check the server log (HTTP ${status}).`;
}

export const SERVER_DOWN = 'Server not reachable. Start it with npm run dev, then try again.';
