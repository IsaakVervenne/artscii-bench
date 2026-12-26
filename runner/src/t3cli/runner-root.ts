// The folders the runner owns on its host (ADR 0001):
//   <root>/home/                 registered once as a T3 project for the health check; no thread starts there
//   <root>/runs/<run-id>/        one T3 project per run; the agent works in it
//   <root>/archive/<run-id>/turn-<n>/   a copy of each collected file, made at once
//   <root>/state/<run-id>.json   the runner's own record of a run's turns (times, interrupts, file snapshots)
//   <root>/config/               the /mcp credential from the one-time sign-in; never leaves the host
// The root is never inside a repo checkout: run threads have full user rights, and an agent working in a
// checkout would stumble into its files.
import { existsSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface RunnerRoot {
  root: string;
  home: string;
  runs: string;
  archive: string;
  state: string;
  config: string;
}

/** `%LOCALAPPDATA%\artscii-runner` on Windows, `$XDG_DATA_HOME/artscii-runner` (or `~/.local/share`) elsewhere. */
export function defaultRunnerRoot(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  if (platform === 'win32') {
    return path.win32.join(
      env.LOCALAPPDATA ?? path.win32.join(home, 'AppData', 'Local'),
      'artscii-runner',
    );
  }
  return path.posix.join(
    env.XDG_DATA_HOME ?? path.posix.join(home, '.local', 'share'),
    'artscii-runner',
  );
}

/** The nearest folder at or above `dir` that holds a `.git` entry, or null. */
export function enclosingCheckout(dir: string): string | null {
  let current = path.resolve(dir);
  for (;;) {
    if (existsSync(path.join(current, '.git'))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function prepareRunnerRoot(root: string): RunnerRoot {
  const resolved = path.resolve(root);
  const checkout = enclosingCheckout(resolved);
  if (checkout) {
    throw new Error(
      `The runner root ${resolved} is inside the git checkout ${checkout}. Run threads work there with full ` +
        'rights; set ARTSCII_RUNNER_ROOT to a folder outside any repo and synced folder.',
    );
  }
  const r: RunnerRoot = {
    root: resolved,
    home: path.join(resolved, 'home'),
    runs: path.join(resolved, 'runs'),
    archive: path.join(resolved, 'archive'),
    state: path.join(resolved, 'state'),
    config: path.join(resolved, 'config'),
  };
  for (const dir of [r.home, r.runs, r.archive, r.state, r.config])
    mkdirSync(dir, { recursive: true });
  return r;
}

// Run ids are ULIDs; anything else could step out of the runs folder.
const SAFE_ID = /^[A-Za-z0-9-]{1,64}$/;

export function safeRunId(runId: string): string {
  if (!SAFE_ID.test(runId)) throw new Error(`Unsafe run id "${runId}" for a folder name.`);
  return runId;
}

export function runFolder(r: RunnerRoot, runId: string): string {
  return path.join(r.runs, safeRunId(runId));
}

export function archiveFolder(r: RunnerRoot, runId: string, ordinal: number): string {
  return path.join(r.archive, safeRunId(runId), `turn-${ordinal}`);
}

export function stateFile(r: RunnerRoot, runId: string): string {
  return path.join(r.state, `${safeRunId(runId)}.json`);
}
