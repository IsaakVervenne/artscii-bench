// The signal of page-gone.ts without a browser: the first signal wins, an error waits a moment for it and is the
// worker's without it, a close the worker caused is no signal, and a hung close is told apart.
import { EventEmitter } from 'node:events';
import type { BrowserContext, Page } from 'playwright-core';
import { describe, expect, it } from 'vitest';
import { closeWithin, trackPageGone } from './page-gone.ts';

/** A context and page that are only event emitters: enough for the watch's listeners. */
function fakes() {
  const context = new EventEmitter();
  const page = Object.assign(new EventEmitter(), { isClosed: () => false });
  return {
    context: context as unknown as BrowserContext,
    page: page as unknown as Page,
    emitPage: () => context.emit('page', page),
    crash: () => page.emit('crash'),
    close: () => page.emit('close'),
  };
}

describe('page-gone', () => {
  it('takes a crash of the first page of the run, and keeps the first signal', async () => {
    const f = fakes();
    const t = trackPageGone(50);
    t.watch.prepare(f.context);
    f.emitPage();
    t.watch.loaded(f.page);
    f.crash();
    f.close();
    expect(t.gone()?.how).toBe('crashed');
    expect((await t.signal).how).toBe('crashed');
  });

  it('ignores a close the worker started, and later pages', () => {
    const f = fakes();
    const t = trackPageGone(50);
    t.watch.prepare(f.context);
    f.emitPage();
    t.watch.loaded(f.page);
    const popup = new EventEmitter();
    (f.context as unknown as EventEmitter).emit('page', popup);
    popup.emit('crash');
    expect(t.gone()).toBeNull();
    t.watch.closing();
    f.close();
    expect(t.gone()).toBeNull();
  });

  it('explains an error by a signal that follows it, or rethrows it as a worker error', async () => {
    const f = fakes();
    const t = trackPageGone(1000);
    t.watch.prepare(f.context);
    f.emitPage();
    const explained = t.explain(new Error('Target crashed'));
    setTimeout(f.crash, 20);
    expect((await explained).how).toBe('crashed');

    const quiet = trackPageGone(30);
    const bug = new TypeError('worker bug');
    await expect(quiet.explain(bug)).rejects.toBe(bug);
  });

  it('says whether a close hung past its grace', async () => {
    expect(await closeWithin(() => Promise.resolve(), 50)).toBe(false);
    expect(await closeWithin(() => Promise.reject(new Error('already closed')), 50)).toBe(false);
    expect(await closeWithin(() => new Promise(() => undefined), 30)).toBe(true);
  });
});
