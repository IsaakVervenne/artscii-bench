// Closes the Chromium a browser test launched, from its afterAll hook. Used by every *.browser.test.ts in
// the repo; nothing outside tests calls it.
import type { Browser } from 'playwright-core';

/**
 * How long Chromium gets to exit after `browser.close()` before it is killed. It exits in well under a second on an
 * idle machine, and in this branch's full checks too; a Chromium that still runs after this is stuck.
 */
export const BROWSER_CLOSE_GRACE_MS = 10_000;

/** How long a killed Chromium gets to exit before closeBrowser returns `exiting`. */
export const BROWSER_KILL_WAIT_MS = 5_000;

/**
 * The timeout for an afterAll hook that calls closeBrowser: the grace and the kill wait, plus room for whatever
 * else the hook closes (servers, databases). Pass it as the hook's second argument.
 */
export const BROWSER_CLOSE_HOOK_MS = 30_000;

/**
 * - `closed`: Chromium disconnected after close().
 * - `killed`: it did not, so it was killed, and it disconnected within the kill wait.
 * - `exiting`: it was killed, but had not disconnected by the end of the kill wait. A killed Chromium runs no more
 *   code, but a thread waiting in the kernel for disk I/O finishes that wait before the process can end, and a SIGKILL
 *   cannot interrupt it: on a busy disk, threads waiting for an ext4 journal commit held a killed Chromium for 5 to
 *   15 s and longer. It ends on its own once that I/O is done.
 * - `abandoned`: there was no kill to call, or the kill call failed, so Chromium may still run.
 */
export type CloseOutcome = 'closed' | 'killed' | 'exiting' | 'abandoned';

export interface CloseBrowserOptions {
  graceMs?: number;
  killWaitMs?: number;
}

/**
 * Playwright's client object for the browser. `killForTests` is Playwright's own internal kill: it SIGKILLs the
 * process group it launched Chromium in (`process.kill(-pid)`, so the zygote, GPU and renderer processes go too).
 * The public `Browser` has no process handle for a launched browser; only `BrowserServer` has one.
 * close-browser.browser.test.ts fails when an upgrade of playwright-core drops or renames it.
 */
interface BrowserChannel {
  killForTests?: (params: Record<string, never>) => Promise<void>;
}

/**
 * Closes `browser` and returns once its Chromium has disconnected, killing it when it has not within the grace, so
 * closing never fails a suite and never leaves a Chromium running. It returns within the grace plus the kill wait, also
 * when a killed Chromium takes longer to end (`exiting`, see CloseOutcome). A browser that never launched
 * (`undefined`) counts as closed.
 *
 * It waits for the browser to disconnect, not for `close()` to resolve: `close()` (and the kill) resolve only after
 * Playwright has removed Chromium's temporary profile folder. On a busy test host that folder can sit on a disk that is
 * slow under load, and that removal is what outran vitest's 10 s hook timeout: in one full check
 * Chromium had exited but the folder was still being removed 15 s after the close began. The removal goes on in the
 * background; a test process that exits first leaves the folder behind in the temp directory.
 *
 * Disconnected is not the same as exited on a graceful close. Chromium closes its DevTools pipe and then
 * finishes its shutdown, so after `closed` its processes can still run: up to 5.2 s in a loop under load,
 * about 20 ms when idle. They exit on their own, and Playwright SIGKILLs any that still run when the test
 * process exits. The public API has no signal for the real exit, so the helper does not wait for it. After `killed`
 * and `exiting` every process in the group has been sent SIGKILL and runs no more code; under disk load some can
 * still take seconds to end.
 */
export async function closeBrowser(
  browser: Browser | null | undefined,
  options: CloseBrowserOptions = {},
): Promise<CloseOutcome> {
  if (!browser) return 'closed';
  const graceMs = options.graceMs ?? BROWSER_CLOSE_GRACE_MS;
  const killWaitMs = options.killWaitMs ?? BROWSER_KILL_WAIT_MS;

  const exited = new Promise<true>((resolve) => {
    if (!browser.isConnected()) resolve(true);
    else browser.once('disconnected', () => resolve(true));
  });
  // A close that throws while Chromium still runs is handled like one that hangs: the grace runs out, then the kill.
  void browser.close().catch(() => undefined);
  if (await within(exited, graceMs, false)) return 'closed';

  const late = `closeBrowser: Chromium was still running ${graceMs} ms after close()`;
  const channel = (browser as unknown as { _channel?: BrowserChannel })._channel;
  const kill = channel?.killForTests;
  if (typeof kill !== 'function') {
    console.warn(
      `${late} and playwright-core has no killForTests to kill it; it is left to the test process to clean up ` +
        'when it exits.',
    );
    return 'abandoned';
  }
  // killForTests sends the SIGKILL at once but resolves only after the exit and the profile folder removal, so only a
  // failure of the call tells the helper something here: then the SIGKILL may not have been sent.
  let killError: unknown;
  const killFailed = new Promise<'failed'>((resolve) => {
    Promise.resolve()
      .then(() => kill.call(channel, {}))
      .catch((error: unknown) => {
        killError = error;
        resolve('failed');
      });
  });
  const afterKill = await within(
    Promise.race([exited.then(() => 'exited' as const), killFailed]),
    killWaitMs,
    'pending' as const,
  );
  // A call that failed because the browser went away can settle a tick before the disconnect: the state decides.
  if (afterKill === 'exited' || !browser.isConnected()) {
    console.warn(`${late}, so it was killed.`);
    return 'killed';
  }
  if (afterKill === 'failed') {
    console.warn(`${late} and the kill failed (${String(killError)}); it may still be running.`);
    return 'abandoned';
  }
  // Waiting longer would only move the wait for the disk into the caller's hook, whose time is bounded.
  console.warn(
    `${late}, so it was killed, but it had not exited ${killWaitMs} ms later. A killed process runs no more code; ` +
      'its threads are probably still waiting for disk I/O a kill cannot interrupt, and it ends when that is done.',
  );
  return 'exiting';
}

/** `promise`'s value, or `fallback` once `ms` have passed; the timer is cleared either way. */
async function within<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
