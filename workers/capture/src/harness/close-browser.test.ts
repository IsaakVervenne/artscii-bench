import type { Browser } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeBrowser } from './close-browser.ts';

/** What a fake call does: `exit` disconnects the browser, the way Chromium's process exiting does. */
type Step = (exit: () => void) => Promise<void>;

const exitsNow: Step = async (exit) => exit();
const hangs: Step = () => new Promise<void>(() => undefined);
// Chromium exits, but Playwright's call stays pending while it removes the profile folder on a slow disk.
const exitsThenHangs: Step = (exit) => {
  exit();
  return new Promise<void>(() => undefined);
};

/** A stand-in for a launched Browser: just the calls closeBrowser makes. */
function fakeBrowser(close: Step, killForTests?: Step) {
  let connected = true;
  const listeners: (() => void)[] = [];
  const exit = () => {
    connected = false;
    for (const listener of listeners.splice(0)) listener();
  };
  const kill = killForTests ? vi.fn(() => killForTests(exit)) : undefined;
  const browser = {
    close: vi.fn(() => close(exit)),
    isConnected: () => connected,
    once: (event: string, listener: () => void) => {
      if (event === 'disconnected') listeners.push(listener);
    },
    _channel: kill ? { killForTests: kill } : {},
  };
  return { browser: browser as unknown as Browser, close: browser.close, kill };
}

describe('closeBrowser', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('treats a browser that never launched as closed', async () => {
    expect(await closeBrowser(undefined)).toBe('closed');
  });

  it('returns as soon as Chromium exits and kills nothing', async () => {
    const fake = fakeBrowser(exitsNow, exitsNow);
    expect(await closeBrowser(fake.browser, { graceMs: 5_000 })).toBe('closed');
    expect(fake.close).toHaveBeenCalledOnce();
    expect(fake.kill).not.toHaveBeenCalled();
  });

  it('does not wait for the profile folder clean-up once Chromium has exited', async () => {
    const fake = fakeBrowser(exitsThenHangs, exitsNow);
    const started = Date.now();
    expect(await closeBrowser(fake.browser, { graceMs: 5_000 })).toBe('closed');
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(fake.kill).not.toHaveBeenCalled();
  });

  it('kills a browser whose close never ends, within the grace', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fake = fakeBrowser(hangs, exitsThenHangs);
    const started = Date.now();
    expect(await closeBrowser(fake.browser, { graceMs: 50, killWaitMs: 5_000 })).toBe('killed');
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(fake.kill).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('so it was killed'));
  });

  it('kills a browser whose close throws while Chromium still runs', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fake = fakeBrowser(() => Promise.reject(new Error('Target closed')), exitsNow);
    expect(await closeBrowser(fake.browser, { graceMs: 50 })).toBe('killed');
    expect(fake.kill).toHaveBeenCalledOnce();
  });

  it('returns exiting, within the kill wait, when a killed Chromium has not exited yet', async () => {
    // What a busy disk does to a real kill: the SIGKILL is sent, but Chromium's threads finish their disk I/O
    // before the process ends, and Playwright's kill call stays pending until it has.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fake = fakeBrowser(hangs, hangs);
    const started = Date.now();
    expect(await closeBrowser(fake.browser, { graceMs: 50, killWaitMs: 50 })).toBe('exiting');
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(fake.kill).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('had not exited 50 ms later'));
  });

  it('gives up without failing when the kill call fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fake = fakeBrowser(hangs, () => Promise.reject(new Error('protocol error')));
    const started = Date.now();
    expect(await closeBrowser(fake.browser, { graceMs: 50, killWaitMs: 5_000 })).toBe('abandoned');
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('the kill failed (Error: protocol error)'),
    );
  });

  it('counts a kill call that fails as Chromium goes away as killed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fake = fakeBrowser(hangs, async (exit) => {
      exit();
      throw new Error('Target closed');
    });
    expect(await closeBrowser(fake.browser, { graceMs: 50 })).toBe('killed');
  });

  it('gives up without failing when playwright-core has no kill to call', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fake = fakeBrowser(hangs);
    expect(await closeBrowser(fake.browser, { graceMs: 50 })).toBe('abandoned');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no killForTests'));
  });
});
