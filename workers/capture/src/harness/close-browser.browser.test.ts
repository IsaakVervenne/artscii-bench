// closeBrowser against a real Chromium (`npx playwright-core install chromium-headless-shell` once). The kill path
// leans on playwright-core's internal killForTests; this fails when an upgrade drops or renames it.
import { readdirSync, readFileSync } from 'node:fs';
import { chromium, type Browser } from 'playwright-core';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { BROWSER_CLOSE_HOOK_MS, closeBrowser } from './close-browser.ts';

interface Proc {
  pid: number;
  comm: string;
  state: string;
  ppid: number;
  pgrp: number;
  /** Start time in clock ticks since boot: with the pid, it names one process even after the pid is reused. */
  start: string;
}

/** One process from /proc (Linux only), or undefined once it is gone. */
function proc(pid: number): Proc | undefined {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return undefined; // gone between the listing and the read
  }
  // "pid (comm) state ppid pgrp ... starttime": comm can hold spaces and brackets, so split after its last ')'.
  const close = stat.lastIndexOf(')');
  const fields = stat.slice(close + 2).split(' ');
  return {
    pid,
    comm: stat.slice(stat.indexOf('(') + 1, close),
    state: fields[0] ?? '',
    ppid: Number(fields[1]),
    pgrp: Number(fields[2]),
    start: fields[19] ?? '',
  };
}

function processes(): Proc[] {
  return readdirSync('/proc')
    .filter((entry) => /^\d+$/.test(entry))
    .map((entry) => proc(Number(entry)))
    .filter((p) => p !== undefined);
}

const key = (p: Proc) => `${p.pid}@${p.start}`;

/** The Chromium browser processes this test process launched, each the leader of its own process group. */
function chromiumLeaders(): Proc[] {
  return processes().filter(
    (p) => p.ppid === process.pid && p.pid === p.pgrp && p.comm.startsWith('chrome'),
  );
}

/** SIGKILL is signal 9, bit 8 of the hex masks in /proc/<pid>/status. */
const SIGKILL_BIT = 1n << 8n;

/**
 * `p` while it is the same process, not a zombie and not sent a SIGKILL: a process that still runs code of its own.
 * A SIGKILL sent to a process stays in its shared pending set (`ShdPnd`) until it is gone; its threads run no more
 * user code, but one waiting in the kernel for disk I/O finishes that wait first, which on a busy disk took 5 to 15 s
 * and longer. Zombies are dead, waiting for their parent to reap them.
 */
function notKilled(p: Proc): (Proc & { shdPnd: string }) | undefined {
  const now = proc(p.pid);
  if (!now || now.start !== p.start || now.state === 'Z') return undefined;
  let shdPnd: string;
  try {
    shdPnd =
      /^ShdPnd:\s*([0-9a-f]+)$/m.exec(readFileSync(`/proc/${p.pid}/status`, 'utf8'))?.[1] ?? '0';
  } catch {
    return undefined; // gone since the stat read
  }
  return (BigInt(`0x${shdPnd}`) & SIGKILL_BIT) === 0n ? { ...now, shdPnd } : undefined;
}

describe('closeBrowser in Chromium', () => {
  const launched: Browser[] = [];

  afterAll(async () => {
    for (const browser of launched) await closeBrowser(browser);
  }, BROWSER_CLOSE_HOOK_MS);

  /**
   * Launches a Chromium with a page open (so there is a renderer to take down too) and returns it with the processes
   * of its own group. Only that group: the Chromium an earlier test closed can still be finishing its graceful exit
   * (measured up to 5.2 s under load), and the kill does not touch it.
   */
  async function launch(): Promise<{ browser: Browser; group: Proc[] }> {
    const linux = process.platform === 'linux';
    const earlier = new Set(linux ? chromiumLeaders().map(key) : []);
    const browser = await chromium.launch();
    launched.push(browser);
    await (await browser.newPage()).setContent('<p>open</p>');
    if (!linux) return { browser, group: [] };
    const leaders = new Set(
      chromiumLeaders()
        .filter((p) => !earlier.has(key(p)))
        .map((p) => p.pid),
    );
    expect(leaders.size).toBe(1);
    return { browser, group: processes().filter((p) => leaders.has(p.pgrp) && p.state !== 'Z') };
  }

  it('closes a browser normally', async () => {
    const { browser } = await launch();
    expect(await closeBrowser(browser)).toBe('closed');
    expect(browser.isConnected()).toBe(false);
  }, 60_000);

  it('kills Chromium when the close does not finish within the grace', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { browser, group } = await launch();
    const linux = process.platform === 'linux';
    if (linux) expect(group.length).toBeGreaterThan(1);
    const pgrp = group[0]?.pgrp;
    // A stopped Chromium cannot close itself, so only the kill ends it. Without the stop, a helper that never kills
    // still passed 2 of 5 runs: the graceful close finished within the kill wait. SIGKILL ends stopped
    // processes too. Outside Linux there is no group to stop, and graceMs 0 makes the kill land during close().
    if (pgrp !== undefined) process.kill(-pgrp, 'SIGSTOP');
    try {
      const outcome = await closeBrowser(browser, { graceMs: linux ? 500 : 0 });
      // `exiting` is a kill whose exit the default 5 s kill wait did not see. With a disk busy writing, the killed
      // Chromium's threads sat in uninterruptible waits for an ext4 journal commit (`jbd2_log_wait_commit`) for 5 to
      // 15 s and longer, and the disconnect comes only once the last of them is done: in a loop with a dd next to it,
      // 5 of 5 kills came out that way. No helper can make the kernel finish that I/O sooner, so the test
      // accepts it and checks below that the kill itself happened.
      expect(['killed', 'exiting']).toContain(outcome);
      if (outcome === 'killed') expect(browser.isConnected()).toBe(false);
      // Outside Linux there is no /proc to read the processes and their pending signals from, so only the outcome
      // above is checked there, and a helper that reports a kill without killing would pass. CI and capture-host run
      // Linux, where the check below catches that.
      if (!linux) return;
      // Every process of that Chromium, child processes included, has been killed: gone, a zombie or sent a SIGKILL.
      // The group was stopped, so nothing but the helper's kill can have done that. The kill SIGKILLs the whole group
      // in one call, before closeBrowser returns either outcome, so one look is enough; on a failure the message lists
      // what still runs.
      const running = group.map(notKilled).filter((p) => p !== undefined);
      expect(
        running.map(
          (p) =>
            `${p.pid} ${p.comm} state ${p.state} ShdPnd ${p.shdPnd} ppid ${p.ppid} pgrp ${p.pgrp}`,
        ),
      ).toEqual([]);
    } finally {
      // When the helper did not kill it, the stopped group must not outlive the test: take it down here.
      if (pgrp !== undefined) {
        try {
          process.kill(-pgrp, 'SIGKILL');
        } catch {
          // ESRCH: the group is gone, as it should be.
        }
      }
      vi.restoreAllMocks();
    }
  }, 60_000);
});
