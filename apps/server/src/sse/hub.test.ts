import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.ts';
import { closeHubOnShutdown, createSseHub, type SseHub } from './hub.ts';

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

interface Reader {
  next(): Promise<{ event: string; data: string }>;
  cancel(): Promise<void>;
}

/** Reads `event:`/`data:` frames from a fetch body, skipping comments and the retry line. */
function frames(body: ReadableStream<Uint8Array>): Reader {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    async next() {
      for (;;) {
        const end = buffer.indexOf('\n\n');
        if (end >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const event = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (event && data !== undefined) return { event, data };
          continue;
        }
        const chunk = await reader.read();
        if (chunk.done) throw new Error('stream ended');
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    },
    cancel: () => reader.cancel(),
  };
}

async function serve(hub: SseHub): Promise<string> {
  app = buildApp();
  closeHubOnShutdown(app, hub);
  app.get('/stream', (req, reply) => hub.handle(req, reply));
  return app.listen({ host: '127.0.0.1', port: 0 });
}

describe('SSE hub', () => {
  it('sends the snapshot at once, then only when it changed, and ends streams on close', async () => {
    let value = { n: 1, at: 'a' };
    const hub = createSseHub({
      event: 'board',
      snapshot: () => value,
      changeKey: (s) => s.n,
      pollMs: 20,
    });
    const base = await serve(hub);
    const res = await fetch(`${base}/stream`);
    expect(res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    const stream = frames(res.body!);

    expect(await stream.next()).toEqual({ event: 'board', data: '{"n":1,"at":"a"}' });
    expect(hub.clients()).toBe(1);
    expect(hub.polling()).toBe(true);
    // A change outside the change key is not sent; the next real change is.
    value = { n: 1, at: 'b' };
    await new Promise((r) => setTimeout(r, 60));
    value = { n: 2, at: 'c' };
    expect(await stream.next()).toEqual({ event: 'board', data: '{"n":2,"at":"c"}' });

    value = { n: 3, at: 'd' };
    hub.notify();
    expect(await stream.next()).toEqual({ event: 'board', data: '{"n":3,"at":"d"}' });

    // app.close() would hang on an open stream without the preClose hook.
    await app!.close();
    app = undefined;
    await expect(stream.next()).rejects.toThrow();
    expect(hub.clients()).toBe(0);
    expect(hub.polling()).toBe(false);
  }, 10_000);

  it('drops a client that leaves and stops polling when none is left', async () => {
    let reads = 0;
    const hub = createSseHub({
      event: 'board',
      snapshot: () => {
        reads++;
        return { n: reads };
      },
      pollMs: 20,
    });
    const base = await serve(hub);
    const abort = new AbortController();
    const res = await fetch(`${base}/stream`, { signal: abort.signal });
    const stream = frames(res.body!);
    await stream.next();
    // The poll timer runs while the client listens.
    await stream.next();
    abort.abort();
    for (let i = 0; i < 50 && hub.clients() > 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(hub.clients()).toBe(0);
    // A timer left running would keep waking up for nobody, once per poll, for as long as the server runs.
    expect(hub.polling()).toBe(false);
    const after = reads;
    await new Promise((r) => setTimeout(r, 150));
    expect(reads).toBe(after);
  }, 10_000);
});
