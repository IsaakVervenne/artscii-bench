// Runner settings from the environment (the server's .env during development). Every key is optional; the
// defaults follow ADR 0001.
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FAKE_HOST_PREFIX } from '@artscii/shared/runs';
import { resolveBaseDir, resolveCliPath } from './cli.ts';
import { MCP_CREDENTIAL_FILE } from './mcp.ts';
import { defaultRunnerRoot } from './runner-root.ts';

/** Turn timeouts and approval grace. */
export const TURN_TIMEOUTS = {
  agenticMs: 30 * 60 * 1000,
  oneShotMs: 10 * 60 * 1000,
  approvalGraceMs: 2 * 60 * 1000,
} as const;

/**
 * Claim slots when ARTSCII_RUNNER_SLOTS is not set: the highest max_parallel in use when it was
 * chosen, so one account runs as many turns as the user allowed it without a setting per host, while a small host
 * still sees at most three agent turns from this runner.
 */
export const DEFAULT_RUNNER_SLOTS = 3;
/** The most ARTSCII_RUNNER_SLOTS takes: every slot can be an agent turn on this host, with its memory and CPU. */
export const MAX_RUNNER_SLOTS = 8;

export interface RunnerConfig {
  /** The `host` row this runner drives: `notebook`, `studio`, ... */
  hostId: string;
  cliPath: string;
  baseDir: string | null;
  /** Where T3 keeps `caches/` and `userdata/`: the base dir, `T3CODE_HOME`, or `~/.t3`. */
  t3Home: string;
  runnerRoot: string;
  /** Whether to use `/mcp` for interrupt and archive. Off until the user has done the one-time sign-in. */
  mcpEnabled: boolean;
  mcpCredentialFile: string;
  /** How many turns the runner drives at once, from ARTSCII_RUNNER_SLOTS. */
  slots: number;
}

type Env = Record<string, string | undefined>;

/**
 * What a relative ARTSCII_RUNNER_ROOT means: the repo root, as for DATA_DIR. Not the current folder, because the
 * server runs from apps/server and `npm run mcp-signin -w @artscii/runner` from runner/, so the sign-in would
 * write the credential where the server never looks.
 */
export const RUNNER_REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

const on = (v: string | undefined) => /^(1|true|on|yes)$/i.test(v?.trim() ?? '');

/**
 * ARTSCII_RUNNER_SLOTS: claim slots, 1 to MAX_RUNNER_SLOTS, DEFAULT_RUNNER_SLOTS when unset. A value out of
 * range stops the runner at start rather than being clamped, so a typo never runs eight turns on a small host.
 */
export function parseRunnerSlots(raw: string | undefined): number {
  const value = raw?.trim();
  if (!value) return DEFAULT_RUNNER_SLOTS;
  const n = Number(value);
  if (!/^\d+$/.test(value) || n < 1 || n > MAX_RUNNER_SLOTS) {
    throw new Error(
      `ARTSCII_RUNNER_SLOTS "${value}" must be a whole number from 1 to ${MAX_RUNNER_SLOTS}: how many turns this ` +
        `runner drives at once (default ${DEFAULT_RUNNER_SLOTS}; 1 drives one turn at a time).`,
    );
  }
  return n;
}

export function loadRunnerConfig(
  env: Env = process.env,
  repoRoot: string = RUNNER_REPO_ROOT,
): RunnerConfig {
  const baseDir = resolveBaseDir(env.T3_BASE_DIR);
  const runnerRoot = path.resolve(
    repoRoot,
    env.ARTSCII_RUNNER_ROOT?.trim() || defaultRunnerRoot(env),
  );
  const hostId = (env.ARTSCII_RUNNER_HOST_ID?.trim() || os.hostname()).toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(hostId)) {
    throw new Error(
      `ARTSCII_RUNNER_HOST_ID "${hostId}" is not a host id: use lowercase letters, digits and dashes, such as notebook.`,
    );
  }
  // The fake launcher's hosts carry this prefix, and the run board and capture sweep show their flagged runs
  // (fakeRun() in apps/server/src/runs/counted.ts). A real host must never pass for one.
  if (hostId.startsWith(FAKE_HOST_PREFIX)) {
    throw new Error(
      `ARTSCII_RUNNER_HOST_ID "${hostId}" starts with "${FAKE_HOST_PREFIX}", which is kept for the fake launcher's hosts. Pick another id, such as notebook.`,
    );
  }
  return {
    hostId,
    cliPath: resolveCliPath(env.T3_CLI),
    baseDir,
    t3Home: baseDir ?? (env.T3CODE_HOME?.trim() || path.join(os.homedir(), '.t3')),
    runnerRoot,
    mcpEnabled: on(env.ARTSCII_T3_MCP),
    mcpCredentialFile: path.join(runnerRoot, 'config', MCP_CREDENTIAL_FILE),
    slots: parseRunnerSlots(env.ARTSCII_RUNNER_SLOTS),
  };
}
