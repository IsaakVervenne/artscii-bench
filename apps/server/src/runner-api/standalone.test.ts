// End to end: the server listens on a loopback port with the whole API, and the standalone runner runs as
// a process of its own (`node runner/src/main.ts`) with a runner token, against the fake `t3` CLI. A queued run
// goes claim → start → poll → collect → upload, and lands as a turn, an output file and a finished job, exactly
// as the in-process runner stores it. Nothing here talks to a real T3.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FAKE_T3 } from '../../../../runner/test/fake-t3-state.ts';
import { harness, type Harness } from '../../../../runner/test/harness.ts';
import { buildFullApp, makeToken, type FullApp } from '../auth/test-helpers.ts';
import { resolveOutputPath } from '../outputs/storage.ts';
import { DOC, queuedRun } from './test-helpers.ts';

const MAIN = fileURLToPath(new URL('../../../../runner/src/main.ts', import.meta.url));

/**
 * A `t3` the runner can spawn like the real one: the fake CLI behind a one-line wrapper. On Windows the node it
 * starts carries the harness folder's name on its command line (`--title`), so teardown can find it (`stopRunner`).
 */
function fakeCliCommand(dir: string): string {
  if (process.platform === 'win32') {
    const file = path.join(dir, 'fake-t3.cmd');
    writeFileSync(file, `@"${process.execPath}" --title=${path.basename(dir)} "${FAKE_T3}" %*\r\n`);
    return file;
  }
  const file = path.join(dir, 'fake-t3');
  writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_T3}" "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}

interface Child {
  proc: ChildProcess;
  out: string[];
  exited: Promise<number | null>;
  /** The harness folder's name, on the command line of every fake `t3` process this runner starts (Windows). */
  marker: string;
}

// The runner gets a process group of its own on POSIX, so teardown can reach the fake `t3` processes it spawned
// (`/bin/sh` → node): they outlive a runner that exits or is killed, and one still writing its state file into the
// harness folder made `rmSync` fail with ENOTEMPTY after a passed test. Windows has no process groups, and
// only the runner's own child (`cmd.exe`) is in the job object Node kills with the runner: the fake `t3` node under
// it survives, with a parent pid that no longer exists, so neither `taskkill /t` nor a walk by parent pid finds it.
// There teardown finds it by the marker on its command line instead (`fakeCliCommand`).
const OWN_GROUP = process.platform !== 'win32';
/** Bound for a killed group to be gone; SIGKILL cannot be caught, so only a host stalled this long reaches it. */
const GROUP_GONE_MS = 10_000;

// Groups that teardown has not stopped yet. An aborted test run (Ctrl-C) skips `afterEach`, and a runner in a group of
// its own does not get the terminal's SIGINT: it would keep polling a server that is gone for another 10-15 s, and a
// fake `t3` it spawned would go on writing into the harness folder. The worker dies of that signal without an `exit`
// event, so the signal itself kills what is left, then takes its default course again.
const liveGroups = new Set<number>();
function killLiveGroups(): void {
  for (const pgid of liveGroups) {
    try {
      process.kill(-pgid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
  liveGroups.clear();
}
if (OWN_GROUP) {
  process.once('exit', killLiveGroups);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.once(signal, () => {
      killLiveGroups();
      process.kill(process.pid, signal);
    });
  }
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw err;
  }
}

const run = promisify(execFile);

/** The live processes whose command line holds `marker`, on Windows: one PowerShell call, about a second. */
async function windowsProcessesWith(marker: string): Promise<number[]> {
  if (!/^[\w-]+$/.test(marker)) throw new Error(`unexpected process marker ${marker}`);
  const { stdout } = await run(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      // Not this PowerShell, whose own command line holds the marker too.
      `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains('${marker}') } | ForEach-Object { $_.ProcessId }`,
    ],
    { windowsHide: true },
  );
  return stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^\d+$/.test(l))
    .map(Number);
}

/** Kills the runner and everything it spawned, and returns once none of them is left. */
async function stopRunner(child: Child): Promise<void> {
  const pid = child.proc.pid;
  if (pid === undefined) return;
  if (!OWN_GROUP) {
    // The runner first, so it starts nothing more; then the fake `t3` processes it left, until a listing finds none.
    // A `cmd.exe` killed after the listing may have started its node already, hence the loop.
    if (child.proc.exitCode === null && child.proc.signalCode === null) child.proc.kill('SIGKILL');
    await child.exited;
    const deadline = Date.now() + GROUP_GONE_MS;
    for (;;) {
      const left = await windowsProcessesWith(child.marker);
      if (left.length === 0) return;
      if (Date.now() > deadline)
        throw new Error(`fake t3 processes ${left.join(', ')} still there after a kill`);
      for (const p of left) {
        try {
          process.kill(p);
        } catch {
          // Already gone.
        }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  // The group outlives the runner while a fake `t3` it spawned still runs, so it is killed even after an exit.
  if (groupAlive(pid)) process.kill(-pid, 'SIGKILL');
  await child.exited;
  const deadline = Date.now() + GROUP_GONE_MS;
  while (groupAlive(pid)) {
    if (Date.now() > deadline)
      throw new Error(`runner process group ${pid} still there after SIGKILL`);
    await new Promise((r) => setTimeout(r, 20));
  }
  liveGroups.delete(pid);
}

describe('standalone runner process', { timeout: 60_000 }, () => {
  let full: FullApp;
  let h: Harness;
  let token: string;
  let url: string;
  const children: Child[] = [];

  beforeEach(async () => {
    // Sign-in on, as on a server: the runner routes take only the runner token anyway.
    full = buildFullApp({ host: '0.0.0.0' });
    h = harness();
    token = makeToken(full.store, { kind: 'runner', label: 'laptop', hostId: 'notebook' });
    url = await full.app.listen({ host: '127.0.0.1', port: 0 });
  });

  // Above GROUP_GONE_MS plus closing the server; vitest's default hook timeout is 10 s.
  afterEach(async () => {
    try {
      for (const c of children.splice(0)) await stopRunner(c);
    } finally {
      await full.cleanup();
    }
    // Only once nothing the runner started can still write into the folder.
    h.cleanup();
  }, 30_000);

  function startRunner(env: Record<string, string> = {}): Child {
    const proc = spawn(process.execPath, [MAIN], {
      env: {
        PATH: process.env.PATH ?? '',
        SYSTEMROOT: process.env.SYSTEMROOT ?? '',
        HOME: h.dir,
        USERPROFILE: h.dir,
        ARTSCII_SERVER_URL: url,
        ARTSCII_RUNNER_TOKEN: token,
        ARTSCII_RUNNER_HOST_ID: 'notebook',
        ARTSCII_RUNNER_ROOT: path.join(h.dir, 'standalone-root'),
        ARTSCII_RUNNER_POLL_MS: '200',
        T3_CLI: fakeCliCommand(h.dir),
        T3CODE_HOME: h.t3Home,
        FAKE_T3_STATE: h.stateFile,
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: OWN_GROUP,
    });
    const out: string[] = [];
    proc.stdout!.on('data', (d: Buffer) => out.push(d.toString()));
    proc.stderr!.on('data', (d: Buffer) => out.push(d.toString()));
    const exited = new Promise<number | null>((resolve) =>
      proc.once('exit', (code) => resolve(code)),
    );
    if (OWN_GROUP && proc.pid !== undefined) liveGroups.add(proc.pid);
    const child = { proc, out, exited, marker: path.basename(h.dir) };
    children.push(child);
    return child;
  }

  async function until<T>(read: () => T | undefined, what: string, child: Child): Promise<T> {
    const deadline = Date.now() + 40_000;
    for (;;) {
      const value = read();
      if (value !== undefined) return value;
      if (child.proc.exitCode !== null) throw new Error(`runner exited: ${child.out.join('')}`);
      if (Date.now() > deadline)
        throw new Error(`timed out waiting for ${what}: ${child.out.join('')}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  it('claims, starts, collects and uploads a run through the runner API', async () => {
    h.state(
      (s) => (s.nextScript = { runningPolls: 1, files: { 'index.html': DOC }, reply: 'done' }),
    );
    const { runId, jobId } = queuedRun(full.db, full.queue, 'notebook');
    const child = startRunner();

    const run = await until(
      () =>
        full.db
          .prepare<
            [string],
            { status: string; t3_thread_id: string | null; t3_archive: string | null }
          >(`SELECT status, t3_thread_id, t3_archive FROM run WHERE id = ? AND status = 'done'`)
          .get(runId),
      'the run to be done',
      child,
    );
    await until(
      () => (full.queue.get(jobId)?.status === 'done' ? true : undefined),
      'job done',
      child,
    );

    expect(run.t3_thread_id).toMatch(/.+/);
    // No /mcp sign-in in the test, so the thread stays for the retry pass, as with the in-process runner.
    expect(run.t3_archive).toBe('pending');
    const output = full.db
      .prepare<[string], { path: string; extraction: string }>(
        'SELECT path, extraction FROM output WHERE run_id = ?',
      )
      .get(runId)!;
    expect(output.extraction).toBe('file');
    expect(existsSync(resolveOutputPath(full.dataDir, output.path)!)).toBe(true);
    const job = full.queue.get(jobId)!;
    expect(job.claimedBy).toBeNull();
    expect(job.attempts).toBe(1);

    // The thread was started once, through the CLI on the runner's side, and the host reported in.
    const starts = h.state().calls.filter((c) => c.args[0] === 'thread' && c.args[1] === 'start');
    expect(starts).toHaveLength(1);
    const host = full.db
      .prepare<[], { healthy: number; t3_version: string }>(
        `SELECT healthy, t3_version FROM host WHERE id = 'notebook'`,
      )
      .get()!;
    expect(host).toMatchObject({ healthy: 1 });
    const launch = await full.directory.launchHosts();
    expect(launch.find((l) => l.id === 'notebook')).toMatchObject({ online: true });

    // The token never shows in what the runner writes.
    expect(child.out.join('')).not.toContain(token.slice(-43));
    // Windows has no SIGTERM: `kill()` is TerminateProcess there, so no handler runs, and Node cannot send a child
    // the console Ctrl+C that stops it under start-runner.ps1. Teardown stops it.
    if (process.platform === 'win32') return;
    child.proc.kill('SIGTERM');
    expect(await child.exited).toBe(0);
  });

  it('stops with exit 2 when its token is revoked while it waits for work', async () => {
    const child = startRunner();
    await until(
      () => (child.out.join('').includes('runner started') ? true : undefined),
      'the runner to start',
      child,
    );
    await until(
      () =>
        full.db
          .prepare<[], { healthy: number }>(
            `SELECT healthy FROM host WHERE id = 'notebook' AND healthy = 1`,
          )
          .get(),
      'the first health report',
      child,
    );
    full.store.revokeHost('notebook');
    const started = Date.now();
    expect(await child.exited).toBe(2);
    // The waiting claim notices the revocation within a second; the next call is refused.
    expect(Date.now() - started).toBeLessThan(10_000);
    const said = child.out.join('');
    expect(said).toContain('refused the runner token');
    expect(said).not.toContain(token.slice(-43));
  });

  it('stops at once when its token is for another host', async () => {
    const child = startRunner({ ARTSCII_RUNNER_HOST_ID: 'studio' });
    expect(await child.exited).toBe(2);
    const said = child.out.join('');
    expect(said).toContain('token is for host "notebook"');
    expect(said).not.toContain(token.slice(-43));
    // It reported nothing for notebook, claimed nothing and never ran the CLI.
    expect(h.state().calls).toHaveLength(0);
    const host = full.db
      .prepare<[], { healthy: number | null }>(`SELECT healthy FROM host WHERE id = 'notebook'`)
      .get()!;
    expect(host.healthy).toBeNull();
  });

  it('stops at once with a revoked token, without printing it', async () => {
    full.store.revokeHost('notebook');
    const child = startRunner();
    expect(await child.exited).toBe(2);
    const said = child.out.join('');
    expect(said).toContain('refused the runner token');
    expect(said).not.toContain(token.slice(-43));
  });
});
