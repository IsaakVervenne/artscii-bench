// The worker's side of the capture API (apps/server/src/captures/routes.ts, ADR 0011) and of the check job API
// (apps/server/src/checks/routes.ts): same server, same bearer token, same error handling.
import {
  CAPTURE_CLAIM_PATH,
  captureJobApiPath,
  type CaptureClaimResponse,
  type CaptureCompleteRequest,
  type CaptureJob,
} from '@artscii/shared/captures';
import {
  CHECK_CLAIM_PATH,
  checkJobApiPath,
  type CheckClaimResponse,
  type CheckCompleteRequest,
  type CheckJob,
} from '@artscii/shared/checks';
import { STATE_CHANGE_HEADERS } from '@artscii/shared/security';

export type HeldResult = { ok: true } | { ok: false; reason: string };

export interface CaptureClient {
  claim(workerId: string): Promise<CaptureJob | null>;
  heartbeat(jobId: string, workerId: string): Promise<HeldResult>;
  complete(jobId: string, request: CaptureCompleteRequest): Promise<HeldResult>;
  fail(jobId: string, workerId: string, error: string, retry: boolean): Promise<HeldResult>;
}

export interface CheckClient {
  claim(workerId: string): Promise<CheckJob | null>;
  heartbeat(jobId: string, workerId: string): Promise<HeldResult>;
  complete(jobId: string, request: CheckCompleteRequest): Promise<HeldResult>;
  fail(jobId: string, workerId: string, error: string, retry: boolean): Promise<HeldResult>;
}

/** The server did not answer, or answered something other than the API's own errors. */
export class ServerUnreachable extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ServerUnreachable';
  }
}

export interface Api {
  post(path: string, body: unknown): Promise<{ status: number; json: unknown }>;
  held(path: string, body: unknown): Promise<HeldResult>;
  errorOf(json: unknown): string;
}

export function createApi(serverUrl: string, fetchImpl: typeof fetch, token: string | null): Api {
  // In a header only: a token in a URL would land in access logs (ADR 0012).
  const auth: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
  async function post(path: string, body: unknown): Promise<{ status: number; json: unknown }> {
    let res: Response;
    try {
      res = await fetchImpl(`${serverUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...STATE_CHANGE_HEADERS, ...auth },
        body: JSON.stringify(body),
      });
    } catch (error) {
      throw new ServerUnreachable(
        `The ArtSCII server at ${serverUrl} did not answer (${String(error)}).`,
        {
          cause: error,
        },
      );
    }
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { error: text };
    }
    return { status: res.status, json };
  }

  const errorOf = (json: unknown): string =>
    typeof json === 'object' &&
    json !== null &&
    typeof (json as { error?: unknown }).error === 'string'
      ? (json as { error: string }).error
      : JSON.stringify(json);

  async function held(path: string, body: unknown): Promise<HeldResult> {
    const { status, json } = await post(path, body);
    if (status === 200) return { ok: true };
    if (status === 409 || status === 400 || status === 404)
      return { ok: false, reason: errorOf(json) };
    throw new ServerUnreachable(`The server answered ${status} on ${path}: ${errorOf(json)}`);
  }

  return { post, held, errorOf };
}

export function createCaptureClient(
  serverUrl: string,
  fetchImpl: typeof fetch = fetch,
  token: string | null = null,
): CaptureClient {
  const { post, held, errorOf } = createApi(serverUrl, fetchImpl, token);
  return {
    async claim(workerId) {
      const { status, json } = await post(CAPTURE_CLAIM_PATH, { workerId });
      if (status !== 200) {
        throw new ServerUnreachable(`The server answered ${status} to a claim: ${errorOf(json)}`);
      }
      return (json as CaptureClaimResponse).job;
    },
    heartbeat: (jobId, workerId) => held(captureJobApiPath(jobId, 'heartbeat'), { workerId }),
    complete: (jobId, request) => held(captureJobApiPath(jobId, 'complete'), request),
    fail: (jobId, workerId, error, retry) =>
      held(captureJobApiPath(jobId, 'fail'), { workerId, error: error.slice(0, 2000), retry }),
  };
}

export function createCheckClient(
  serverUrl: string,
  fetchImpl: typeof fetch = fetch,
  token: string | null = null,
): CheckClient {
  const { post, held, errorOf } = createApi(serverUrl, fetchImpl, token);
  return {
    async claim(workerId) {
      const { status, json } = await post(CHECK_CLAIM_PATH, { workerId });
      if (status !== 200) {
        throw new ServerUnreachable(
          `The server answered ${status} to a check claim: ${errorOf(json)}`,
        );
      }
      return (json as CheckClaimResponse).job;
    },
    heartbeat: (jobId, workerId) => held(checkJobApiPath(jobId, 'heartbeat'), { workerId }),
    complete: (jobId, request) => held(checkJobApiPath(jobId, 'complete'), request),
    fail: (jobId, workerId, error, retry) =>
      held(checkJobApiPath(jobId, 'fail'), { workerId, error: error.slice(0, 2000), retry }),
  };
}
