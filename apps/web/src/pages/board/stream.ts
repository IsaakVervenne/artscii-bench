import { BOARD_EVENT, type BoardSnapshot } from '@artscii/shared/batches';

export type StreamState = 'connecting' | 'live' | 'reconnecting';

/** `EventSource.CLOSED`, written out so a test can stub the class without its statics. */
const CLOSED = 2;

/** The part of `EventSource` the board uses, so a test can hand in a stub. */
export interface BoardEventSource {
  readonly readyState: number;
  onopen: ((event: Event) => void) | null;
  onerror: ((event: Event) => void) | null;
  addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void;
  close(): void;
}

export interface BoardStreamDeps {
  open(path: string): BoardEventSource;
  fetch(path: string, init: RequestInit): Promise<Response>;
  /** A number in [0, 1) for the retry jitter; `Math.random` unless a test pins it. */
  random?(): number;
}

export interface BoardStreamHandlers {
  snapshot(snapshot: BoardSnapshot): void;
  state(state: StreamState): void;
  /** The server refused the stream with a 401: the session ended. */
  unauthorized(): void;
}

const browserDeps: BoardStreamDeps = {
  open: (path) => new EventSource(path),
  fetch: (path, init) => fetch(path, init),
  random: () => Math.random(),
};

/** The first retry after a refused stream waits about this long; each further failure doubles it. */
export const RETRY_FIRST_MS = 1000;
/** No retry waits longer than this. */
export const RETRY_MAX_MS = 30_000;
/** A 401 check that hangs counts as "not a 401" after this, so a stuck proxy cannot stop the retries. */
const CHECK_TIMEOUT_MS = 10_000;

/**
 * How long to wait before reopening after `failures` refused streams in a row: 1 s doubling up to 30 s, with
 * "equal jitter" (a random point in the upper half), so tabs that lost the server together do not come back in
 * step, and no retry ever waits less than half a second.
 */
export function retryDelay(failures: number, random: () => number): number {
  const ceiling = Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** failures);
  return ceiling / 2 + random() * (ceiling / 2);
}

/**
 * Whether the stream's route answers 401. Only the status matters, so the request is aborted as soon as the
 * headers are in; a server that answers 200 would otherwise keep this second stream open. A network failure is
 * not a 401.
 */
async function answers401(
  deps: BoardStreamDeps,
  path: string,
  signal: AbortSignal,
): Promise<boolean> {
  const request = new AbortController();
  const stop = () => request.abort();
  signal.addEventListener('abort', stop, { once: true });
  const timeout = setTimeout(stop, CHECK_TIMEOUT_MS);
  try {
    const res = await deps.fetch(path, {
      signal: request.signal,
      cache: 'no-store',
      headers: { accept: 'text/event-stream' },
    });
    return res.status === 401;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
    request.abort();
    signal.removeEventListener('abort', stop);
  }
}

/**
 * Follows the board over SSE and returns the function that stops it. `EventSource` reconnects by itself after a
 * network drop; the state says when it is trying.
 *
 * A reconnect that gets any non-200 answer (a 401 when the session was revoked, or an error status from a proxy
 * such as Vite's while the server restarts) closes the source for good, and `error` does not carry the status.
 * That is the only error that leaves the source CLOSED (a network drop leaves it CONNECTING), so at that point
 * the board asks the server once. A 401 shows the sign-in page and ends the stream: retrying would only be
 * refused again. Any other answer opens a new source after `retryDelay`, and the first snapshot resets the
 * delay. That is one check per refused source, never one per browser retry, and a plain network drop costs no
 * request at all.
 */
export function followBoardStream(
  path: string,
  on: BoardStreamHandlers,
  deps: BoardStreamDeps = browserDeps,
): () => void {
  const stopped = new AbortController();
  const random = deps.random ?? Math.random;
  let failures = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let source: BoardEventSource;

  const connect = () => {
    retry = undefined;
    const current = deps.open(path);
    source = current;
    let checked = false;
    current.addEventListener(BOARD_EVENT, (e) => {
      // A snapshot, not a bare open, resets the backoff: a proxy that answers 200 and closes at once would
      // otherwise keep the retries at about a second forever. The server sends one on every open (sse/hub.ts).
      failures = 0;
      on.snapshot(JSON.parse(e.data) as BoardSnapshot);
      on.state('live');
    });
    current.onopen = () => on.state('live');
    current.onerror = () => {
      on.state('reconnecting');
      if (current.readyState !== CLOSED || checked) return;
      checked = true;
      void answers401(deps, path, stopped.signal).then((refused) => {
        if (stopped.signal.aborted) return;
        if (refused) {
          on.unauthorized();
          return;
        }
        retry = setTimeout(connect, retryDelay(failures, random));
        failures += 1;
      });
    };
  };

  connect();
  return () => {
    stopped.abort();
    clearTimeout(retry);
    source.close();
  };
}
