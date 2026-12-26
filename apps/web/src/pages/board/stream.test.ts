import { afterEach, describe, expect, it, vi } from 'vitest';
import { BOARD_EVENT, BOARD_STREAM_PATH } from '@artscii/shared/batches';
import {
  followBoardStream,
  retryDelay,
  RETRY_FIRST_MS,
  RETRY_MAX_MS,
  type BoardEventSource,
  type BoardStreamDeps,
} from './stream.ts';

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 2;

class FakeSource implements BoardEventSource {
  readyState = CONNECTING;
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  closed = false;
  readonly listeners = new Map<string, (event: MessageEvent<string>) => void>();
  addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void {
    this.listeners.set(type, listener);
  }
  close(): void {
    this.closed = true;
    this.readyState = CLOSED;
  }
  open(): void {
    this.readyState = OPEN;
    this.onopen?.(new Event('open'));
  }
  /** What a browser does when the connection drops: it keeps trying, so the source stays CONNECTING. */
  drop(): void {
    this.readyState = CONNECTING;
    this.onerror?.(new Event('error'));
  }
  /** What a browser does on a non-200 answer such as a 401: the source closes for good. */
  refuse(): void {
    this.readyState = CLOSED;
    this.onerror?.(new Event('error'));
  }
}

/** Every `open` hands out a new fake source, the way the browser builds a new `EventSource`. */
function setup(answer: BoardStreamDeps['fetch'], random = () => 0.5) {
  const sources: FakeSource[] = [];
  const fetch = vi.fn<BoardStreamDeps['fetch']>(answer);
  const open = vi.fn(() => {
    const s = new FakeSource();
    sources.push(s);
    return s;
  });
  const deps: BoardStreamDeps = { open, fetch, random };
  const on = { snapshot: vi.fn(), state: vi.fn(), unauthorized: vi.fn() };
  const stop = followBoardStream(BOARD_STREAM_PATH, on, deps);
  return { source: sources[0]!, sources, open, fetch, on, stop };
}

/** Lets the check's promise chain run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Lets the check's promise chain run under fake timers, without moving the clock. */
const flush = () => vi.advanceTimersByTimeAsync(0);

const unavailable = () => Promise.resolve(new Response(null, { status: 503 }));

afterEach(() => {
  vi.useRealTimers();
});

describe('board stream', () => {
  it('passes snapshots on and says when it is live or reconnecting', () => {
    const { source, on } = setup(() => Promise.resolve(new Response(null, { status: 200 })));
    source.open();
    source.listeners.get(BOARD_EVENT)!(new MessageEvent(BOARD_EVENT, { data: '{"hosts":[]}' }));
    expect(on.snapshot).toHaveBeenCalledWith({ hosts: [] });
    source.drop();
    expect(on.state.mock.calls.map(([s]) => s as string)).toEqual(['live', 'live', 'reconnecting']);
  });

  it('reports a 401 once the refused reconnect closes the stream', async () => {
    const { source, fetch, on, stop } = setup(() =>
      Promise.resolve(new Response(null, { status: 401 })),
    );
    source.open();
    source.refuse();
    await settle();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]![0]).toBe(BOARD_STREAM_PATH);
    expect(on.unauthorized).toHaveBeenCalledTimes(1);
    stop();
  });

  it('asks nothing during a network drop, however many retries fail', async () => {
    const { source, open, fetch, on, stop } = setup(() => Promise.reject(new TypeError('offline')));
    source.open();
    for (let i = 0; i < 5; i += 1) source.drop();
    await settle();
    expect(fetch).not.toHaveBeenCalled();
    expect(on.unauthorized).not.toHaveBeenCalled();
    // The browser retries a drop itself; the board opens no second source.
    expect(open).toHaveBeenCalledTimes(1);
    stop();
  });

  it('does not report a sign-in when the check itself fails or gets another status', async () => {
    for (const answer of [
      () => Promise.reject(new TypeError('offline')),
      () => Promise.resolve(new Response(null, { status: 502 })),
      () => Promise.resolve(new Response(null, { status: 200 })),
    ]) {
      const { source, on, stop } = setup(answer);
      source.refuse();
      await settle();
      expect(on.unauthorized).not.toHaveBeenCalled();
      stop();
    }
  });

  it('checks once per closed stream and aborts the check request once it has the status', async () => {
    let seen: AbortSignal | undefined;
    const { source, fetch, stop } = setup((_path, init) => {
      seen = init.signal ?? undefined;
      return Promise.resolve(new Response(null, { status: 200 }));
    });
    source.refuse();
    source.refuse();
    await settle();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(seen?.aborted).toBe(true);
    stop();
  });

  it('stays quiet after the page stopped following the stream', async () => {
    let answer: (res: Response) => void = () => undefined;
    const { source, on, stop } = setup(
      () => new Promise<Response>((resolve) => (answer = resolve)),
    );
    source.refuse();
    stop();
    answer(new Response(null, { status: 401 }));
    await settle();
    expect(source.closed).toBe(true);
    expect(on.unauthorized).not.toHaveBeenCalled();
  });

  it('reopens a refused stream after a delay and goes live on the first good open', async () => {
    vi.useFakeTimers();
    const { sources, open, on, stop } = setup(unavailable);
    sources[0]!.open();
    sources[0]!.refuse();
    await flush();
    expect(on.state).toHaveBeenLastCalledWith('reconnecting');
    // random 0.5 puts the first retry at 750 ms: halfway between 500 and 1000.
    await vi.advanceTimersByTimeAsync(749);
    expect(open).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(open).toHaveBeenCalledTimes(2);
    sources[1]!.open();
    expect(on.state).toHaveBeenLastCalledWith('live');
    sources[1]!.listeners.get(BOARD_EVENT)!(
      new MessageEvent(BOARD_EVENT, { data: '{"hosts":[]}' }),
    );
    expect(on.snapshot).toHaveBeenLastCalledWith({ hosts: [] });
    expect(on.unauthorized).not.toHaveBeenCalled();
    stop();
  });

  it('doubles the delay per refused stream up to 30 s and resets it after a snapshot', async () => {
    vi.useFakeTimers();
    const { sources, open, stop } = setup(unavailable, () => 0.999_999);
    /** Refuses the newest source and returns how long the board waited before it opened the next one. */
    const refuseAndMeasure = async () => {
      const before = open.mock.calls.length;
      sources.at(-1)!.refuse();
      await flush();
      let waited = 0;
      while (open.mock.calls.length === before) {
        await vi.advanceTimersByTimeAsync(100);
        waited += 100;
        expect(waited).toBeLessThanOrEqual(RETRY_MAX_MS);
      }
      return waited;
    };
    const waits: number[] = [];
    for (let i = 0; i < 7; i += 1) waits.push(await refuseAndMeasure());
    expect(waits).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]);
    sources.at(-1)!.open();
    sources.at(-1)!.listeners.get(BOARD_EVENT)!(
      new MessageEvent(BOARD_EVENT, { data: '{"hosts":[]}' }),
    );
    expect(await refuseAndMeasure()).toBe(1000);
    stop();
  });

  it('keeps backing off when a stream opens and closes before its first snapshot', async () => {
    vi.useFakeTimers();
    const { sources, open, stop } = setup(unavailable, () => 0.999_999);
    const waits: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const before = open.mock.calls.length;
      // A proxy that answers 200 and drops the stream at once: open, then refused on the browser's reconnect.
      sources.at(-1)!.open();
      sources.at(-1)!.refuse();
      await flush();
      let waited = 0;
      while (open.mock.calls.length === before) {
        await vi.advanceTimersByTimeAsync(100);
        waited += 100;
      }
      waits.push(waited);
    }
    expect(waits).toEqual([1000, 2000, 4000, 8000]);
    stop();
  });

  it('never waits less than half the delay, whatever the jitter', () => {
    for (let failures = 0; failures < 12; failures += 1) {
      const ceiling = Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** failures);
      expect(retryDelay(failures, () => 0)).toBe(ceiling / 2);
      expect(retryDelay(failures, () => 0.999_999)).toBeLessThanOrEqual(ceiling);
    }
    expect(retryDelay(0, () => 0)).toBe(500);
    expect(retryDelay(100, () => 0.999_999)).toBeLessThanOrEqual(RETRY_MAX_MS);
  });

  it('does not retry after a 401', async () => {
    vi.useFakeTimers();
    const { source, open, on, stop } = setup(() =>
      Promise.resolve(new Response(null, { status: 401 })),
    );
    source.refuse();
    await flush();
    expect(on.unauthorized).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10 * RETRY_MAX_MS);
    expect(open).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    stop();
  });

  it('retries when the 401 check hangs, once the check times out', async () => {
    vi.useFakeTimers();
    const { source, open, on, stop } = setup(
      (_path, init) =>
        new Promise<Response>((_resolve, reject) =>
          init.signal?.addEventListener('abort', () => reject(new DOMException('', 'AbortError'))),
        ),
    );
    source.refuse();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(open).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(open).toHaveBeenCalledTimes(2);
    expect(on.unauthorized).not.toHaveBeenCalled();
    stop();
  });

  it('leaves no timer, check or source behind when the page stops following', async () => {
    vi.useFakeTimers();
    // Stopped while waiting to retry.
    const waiting = setup(unavailable);
    waiting.source.refuse();
    await flush();
    expect(vi.getTimerCount()).toBe(1);
    waiting.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10 * RETRY_MAX_MS);
    expect(waiting.open).toHaveBeenCalledTimes(1);

    // Stopped while the 401 check is still out: its request is aborted and no retry follows.
    let seen: AbortSignal | undefined;
    const checking = setup((_path, init) => {
      seen = init.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) =>
        init.signal?.addEventListener('abort', () => reject(new DOMException('', 'AbortError'))),
      );
    });
    checking.source.refuse();
    checking.stop();
    await flush();
    expect(seen?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(checking.source.closed).toBe(true);

    // Stopped after a retry opened a new source: that one is closed, not the first.
    const retried = setup(unavailable);
    retried.source.refuse();
    await vi.advanceTimersByTimeAsync(RETRY_FIRST_MS);
    expect(retried.sources).toHaveLength(2);
    retried.stop();
    expect(retried.sources[1]!.closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
