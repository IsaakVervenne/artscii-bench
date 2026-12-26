// The state of the fake `t3` CLI (fake-t3.ts), kept in a JSON file so the fake can run as a real child process
// and tests can script it and look at what it was asked. Thread objects start from the recordings in
// fixtures/, so the adapter is tested against the shapes the real CLI printed.
import { closeSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
export const FAKE_T3 = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-t3.ts');

export function fixture<T = unknown>(name: string): T {
  return JSON.parse(readFileSync(path.join(FIXTURES, `${name}.json`), 'utf8')) as T;
}

/** What the next started or sent turn does. */
export interface TurnScript {
  /** `show` calls that still report the turn running. */
  runningPolls: number;
  /** Files (relative to the project root) the agent "writes" when the turn ends. */
  files?: Record<string, string>;
  reply?: string;
  /** `pendingRequestCount` while the turn runs. */
  pendingRequests?: number;
  /** T3's status once the turn ends; default `completed`. */
  endStatus?: string;
  /**
   * The run ends `waiting` on a background task instead, and T3 continues the turn with a run of its own (no
   * `user` message, as on studio on 2026-12-04) that follows this script.
   */
  continueWith?: TurnScript;
  /** `show` calls that find the thread `waiting` before T3 starts the `continueWith` run; default 1. */
  waitingPolls?: number;
  /**
   * Background tasks T3 lists when the run ends without holding the turn open (a dev server left running);
   * the status stays `endStatus`.
   */
  leftRunning?: unknown[];
}

export interface FakeThreadRecord {
  thread: Record<string, unknown>;
  messages: { role: string; runId: string; text: string }[];
  projectPath: string;
  script: TurnScript;
}

export interface FakeState {
  version: string;
  /** Every command fails like a closed T3. */
  down: boolean;
  /** Every command hangs until the caller's timeout. */
  hang: boolean;
  /** The next N `thread show` calls answer "no longer available" even for a known thread. */
  goneShows: number;
  projects: { id: string; path: string; title: string }[];
  threads: FakeThreadRecord[];
  calls: { args: string[]; stdin: string }[];
  nextScript: TurnScript;
}

export function initialState(overrides: Partial<FakeState> = {}): FakeState {
  return {
    version: 't3 v0.1.13-nightly.20261125.5258',
    down: false,
    hang: false,
    goneShows: 0,
    projects: [],
    threads: [],
    calls: [],
    nextScript: {
      runningPolls: 1,
      files: { 'index.html': '<!DOCTYPE html><html><body>hi</body></html>' },
      reply: 'done',
    },
    ...overrides,
  };
}

export function readState(file: string): FakeState {
  return JSON.parse(readFileSync(file, 'utf8')) as FakeState;
}

/** Written whole and renamed into place, so a reader never sees half a file while another process writes. */
export function writeState(file: string, state: FakeState): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  renameSync(tmp, file);
}

/** How long a fake waits for another one's lock before it takes it: the holder died (a CLI timeout killed it). */
const LOCK_STALE_MS = 10_000;

/**
 * Takes the state file's lock; returns the release. Several runner slots can run the fake CLI at once, and
 * each fake process reads, changes and writes the whole file, so without the lock one `thread start` could drop
 * another's thread. Synchronous, because the fake is a short script and the test's fake /mcp writes in between.
 */
export function lockState(file: string): () => void {
  const lock = `${file}.lock`;
  const since = Date.now();
  const nap = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      closeSync(openSync(lock, 'wx'));
      break;
    } catch (err) {
      if ((err as { code?: string }).code !== 'EEXIST') throw err;
      if (Date.now() - since > LOCK_STALE_MS) rmSync(lock, { force: true });
      else Atomics.wait(nap, 0, 0, 2);
    }
  }
  let held = true;
  return () => {
    if (held) rmSync(lock, { force: true });
    held = false;
  };
}

export function updateState(file: string, change: (s: FakeState) => void): FakeState {
  const release = lockState(file);
  try {
    const state = readState(file);
    change(state);
    writeState(file, state);
    return state;
  } finally {
    release();
  }
}
