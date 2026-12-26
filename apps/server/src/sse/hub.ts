// Server-Sent Events for snapshots that change in the database. The hub reads the snapshot
// on a timer while anyone listens and sends it only when it changed. Polling the database instead of hooking
// every writer is deliberate: runs change from the batch routes, from the runners and from the job queue's
// lease sweep, and a hook that one of them forgets would freeze the board without a sign.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { stillAuthorized } from '../auth/guard.ts';

export const SSE_POLL_MS = 1000;
/** A comment line now and then keeps proxies from closing a quiet stream. */
export const SSE_KEEPALIVE_MS = 15_000;
/** How long a browser waits before reconnecting after the stream drops. */
export const SSE_RETRY_MS = 3000;

export interface SseHubOptions<T> {
  event: string;
  snapshot: () => T;
  /** The part of a snapshot that counts as a change; by default all of it. */
  changeKey?: (snapshot: T) => unknown;
  pollMs?: number;
  keepaliveMs?: number;
  log?: { warn(obj: object, msg: string): void };
}

export interface SseHub {
  /** Answers one request with an event stream that stays open until the client leaves or the hub closes. */
  handle(request: FastifyRequest, reply: FastifyReply): void;
  /** Checks for a change now instead of at the next tick, after a write the server made itself. */
  notify(): void;
  clients(): number;
  /** Whether the poll and keepalive timers run; they must stop when the last client leaves. */
  polling(): boolean;
  /** Ends every stream. Fastify waits for open responses on close, so the app calls this in `preClose`. */
  close(): void;
}

interface Client {
  write(chunk: string): void;
  end(): void;
  /** False once the session that opened the stream is revoked, signed out or expired (ADR 0012). */
  authorized(): boolean;
}

export function createSseHub<T>(options: SseHubOptions<T>): SseHub {
  const pollMs = options.pollMs ?? SSE_POLL_MS;
  const keepaliveMs = options.keepaliveMs ?? SSE_KEEPALIVE_MS;
  const changeKey = options.changeKey ?? ((s: T) => s);
  const clients = new Set<Client>();
  let lastKey: string | null = null;
  let lastFrame = '';
  let poll: NodeJS.Timeout | undefined;
  let keepalive: NodeJS.Timeout | undefined;

  const frame = (data: T) => `event: ${options.event}\ndata: ${JSON.stringify(data)}\n\n`;

  function read(): { key: string; frame: string } | null {
    try {
      const snap = options.snapshot();
      return { key: JSON.stringify(changeKey(snap)), frame: frame(snap) };
    } catch (err) {
      options.log?.warn({ err }, 'reading the SSE snapshot failed');
      return null;
    }
  }

  function tick(): void {
    // Checked on every poll, before any data goes out: revocation ends an open stream within one tick.
    for (const c of clients) {
      if (!c.authorized()) {
        clients.delete(c);
        c.end();
      }
    }
    if (clients.size === 0) {
      stopTimers();
      return;
    }
    const next = read();
    if (!next || next.key === lastKey) return;
    lastKey = next.key;
    lastFrame = next.frame;
    for (const c of clients) c.write(lastFrame);
  }

  function startTimers(): void {
    poll ??= setInterval(tick, pollMs);
    keepalive ??= setInterval(() => {
      for (const c of clients) c.write(': keepalive\n\n');
    }, keepaliveMs);
    poll.unref();
    keepalive.unref();
  }

  function stopTimers(): void {
    clearInterval(poll);
    clearInterval(keepalive);
    poll = undefined;
    keepalive = undefined;
    lastKey = null;
  }

  return {
    handle(request, reply) {
      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        // Tells a buffering reverse proxy (nginx, Caddy with buffering on) to pass events through at once.
        'x-accel-buffering': 'no',
      });
      const client: Client = {
        write: (chunk) => {
          res.write(chunk);
        },
        end: () => res.end(),
        authorized: () => stillAuthorized(request),
      };
      clients.add(client);
      startTimers();
      res.write(`retry: ${SSE_RETRY_MS}\n\n`);
      // Every new client gets the current state at once, not only the next change.
      const now = read();
      if (now) {
        if (clients.size === 1) {
          lastKey = now.key;
          lastFrame = now.frame;
        }
        res.write(now.frame);
      } else if (lastFrame) {
        res.write(lastFrame);
      }
      request.raw.on('close', () => {
        clients.delete(client);
        if (clients.size === 0) stopTimers();
      });
    },
    notify: tick,
    clients: () => clients.size,
    polling: () => poll !== undefined || keepalive !== undefined,
    close() {
      for (const c of clients) c.end();
      clients.clear();
      stopTimers();
    },
  };
}

/** Ends the hub's streams before Fastify closes, so `app.close()` does not wait for them forever. */
export function closeHubOnShutdown(app: FastifyInstance, hub: SseHub): void {
  app.addHook('preClose', (done) => {
    hub.close();
    done();
  });
}
