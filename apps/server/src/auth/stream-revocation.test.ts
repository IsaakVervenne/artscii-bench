// A revoked token or a signed-out browser must lose the live board stream too, not only its next request: an
// open event stream would otherwise keep sending run data for as long as the connection lasts (ADR 0012,
// decision 6).
import { request, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { AUTH_SIGN_OUT_PATH } from '@artscii/shared/auth';
import { BOARD_STREAM_PATH } from '@artscii/shared/batches';
import { STATE_CHANGE_HEADERS } from '@artscii/shared/security';
import { parseToken } from './secrets.ts';
import { buildFullApp, makeToken, signIn, type FullApp } from './test-helpers.ts';

let full: FullApp | undefined;

afterEach(async () => {
  await full?.cleanup();
  full = undefined;
});

/** Opens the stream and resolves once its first event arrived; `ended` settles when the server closes it. */
async function openStream(
  port: number,
  cookie: string,
): Promise<{ res: IncomingMessage; ended: Promise<'ended'> }> {
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port,
      path: BOARD_STREAM_PATH,
      headers: { cookie, host: `127.0.0.1:${port}` },
    });
    req.on('response', resolve);
    req.on('error', reject);
    req.end();
  });
  const ended = new Promise<'ended'>((resolve) => {
    res.on('end', () => resolve('ended'));
    res.on('close', () => resolve('ended'));
  });
  await new Promise<void>((resolve) => res.once('data', () => resolve()));
  res.resume();
  return { res, ended };
}

const within = (ms: number) =>
  new Promise<'open'>((resolve) => setTimeout(() => resolve('open'), ms));

/** The hub rechecks the session on every poll; 50 ms instead of the server's 1 s keeps these tests short. */
const POLL_MS = 50;

// No wall-clock window after the revocation or the sign-out: when a loaded host stalls the worker past both
// the hub's tick and such a window, both timers fire in the same turn of the event loop, and the window wins the
// race before the socket's end can be read, although the server ended the stream on time. The tests await the end
// itself instead. A server that never ends the stream still fails them, at this timeout; the setup and the
// still-open check take well under a second.
describe('the live board stream and sign-in', { timeout: 15_000 }, () => {
  it('ends when the session’s token is revoked', async () => {
    full = buildFullApp({ boardPollMs: POLL_MS });
    const token = makeToken(full.store, { kind: 'ui', label: 'phone' });
    const cookie = await signIn(full.app, token);
    await full.app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = full.app.server.address() as AddressInfo;

    const { res, ended } = await openStream(port, cookie);
    expect(res.statusCode).toBe(200);
    // Still open while the session holds, over at least ten polls. A stall can only make this pass, never fail.
    expect(await Promise.race([ended, within(10 * POLL_MS)])).toBe('open');

    full.store.revokeToken(parseToken(token)!.id);
    expect(await ended).toBe('ended');
  });

  it('ends when the browser signs out', async () => {
    full = buildFullApp({ boardPollMs: POLL_MS });
    const cookie = await signIn(full.app, makeToken(full.store, { kind: 'ui', label: 'phone' }));
    await full.app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = full.app.server.address() as AddressInfo;

    const { ended } = await openStream(port, cookie);
    await full.app.inject({
      method: 'POST',
      url: AUTH_SIGN_OUT_PATH,
      headers: { ...STATE_CHANGE_HEADERS, cookie },
    });
    expect(await ended).toBe('ended');
  });
});
