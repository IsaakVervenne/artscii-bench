// Shared setup for the adapter tests: a throwaway folder with the fake CLI's state, a runner root, a T3 home
// with caches, a fake /mcp that records calls, and a clock that moves only when a test moves it.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RunJob } from '@artscii/shared/launcher';
import {
  createT3CliAdapter,
  type T3CliAdapter,
  type T3CliAdapterOptions,
} from '../src/t3cli/adapter.ts';
import { createT3Cli, type T3Cli } from '../src/t3cli/cli.ts';
import type { FencedCollector } from '../src/t3cli/collect.ts';
import type { OrganizeAction, T3Mcp } from '../src/t3cli/mcp.ts';
import { prepareRunnerRoot, type RunnerRoot } from '../src/t3cli/runner-root.ts';
import { FAKE_T3, initialState, updateState, writeState, type FakeState } from './fake-t3-state.ts';

/** The manual rules' happy path and failures, enough for the runner's own tests. */
export const testFenced: FencedCollector = (text) => {
  const open = /```html\s*\n/i.exec(text);
  if (!open) return { ok: false, error: 'no-html', detail: 'no html block' };
  const rest = text.slice(open.index + open[0].length);
  const close = rest.indexOf('```');
  if (close < 0) return { ok: false, error: 'truncated', detail: 'unclosed fence' };
  const html = rest.slice(0, close);
  if (!/<\/html\s*>/i.test(html)) return { ok: false, error: 'truncated', detail: 'no </html>' };
  return { ok: true, html, extraction: 'fenced', warnings: [] };
};

export interface FakeMcp extends T3Mcp {
  calls: { tool: 'interrupt' | OrganizeAction; threadId: string }[];
  /** Actions that throw, to test the settle fallback. */
  failing: Set<string>;
}

export function fakeMcp(stateFile: string): FakeMcp {
  const calls: FakeMcp['calls'] = [];
  const failing = new Set<string>();
  return {
    calls,
    failing,
    async interrupt(threadId) {
      calls.push({ tool: 'interrupt', threadId });
      if (failing.has('interrupt')) throw new Error('interrupt refused');
      // Like T3: the turn ends as interrupted and the pending approval clears.
      updateState(stateFile, (s) => {
        const rec = s.threads.find((r) => r.thread.threadId === threadId);
        if (rec)
          Object.assign(rec.thread, {
            status: 'interrupted',
            activeRunId: null,
            pendingRequestCount: 0,
          });
      });
    },
    async organize(threadId, action) {
      calls.push({ tool: action, threadId });
      if (failing.has(action)) throw new Error(`${action} refused`);
      updateState(stateFile, (s) => {
        const rec = s.threads.find((r) => r.thread.threadId === threadId);
        if (rec && action === 'archive') rec.thread.archived = true;
        if (rec && action === 'unarchive') rec.thread.archived = false;
      });
    },
  };
}

export interface Harness {
  dir: string;
  stateFile: string;
  root: RunnerRoot;
  t3Home: string;
  cli: T3Cli;
  mcp: FakeMcp;
  clock: { now: () => Date; advance: (ms: number) => void; sleep: (ms: number) => Promise<void> };
  adapter: (overrides?: Partial<T3CliAdapterOptions>) => T3CliAdapter;
  state: (change?: (s: FakeState) => void) => FakeState;
  job: (overrides?: Partial<RunJob>) => RunJob;
  cleanup: () => void;
}

export function harness(): Harness {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'artscii-runner-'));
  const stateFile = path.join(dir, 'fake-t3-state.json');
  writeState(stateFile, initialState());
  const root = prepareRunnerRoot(path.join(dir, 'root'));
  const t3Home = path.join(dir, 't3home');
  mkdirSync(path.join(t3Home, 'caches'), { recursive: true });
  writeFileSync(
    path.join(t3Home, 'caches', 'claudeAgent_claude_3.json'),
    JSON.stringify({ driver: 'claudeAgent' }),
  );
  const cli = createT3Cli({
    command: process.execPath,
    prefixArgs: [FAKE_T3],
    env: { ...process.env, FAKE_T3_STATE: stateFile },
    timeoutMs: 15_000,
  });
  const mcp = fakeMcp(stateFile);
  let t = Date.parse('2026-11-27T10:00:00.000Z');
  const clock = {
    now: () => new Date(t),
    advance: (ms: number) => {
      t += ms;
    },
    sleep: async (ms: number) => {
      t += ms;
    },
  };
  return {
    dir,
    stateFile,
    root,
    t3Home,
    cli,
    mcp,
    clock,
    adapter: (overrides = {}) =>
      createT3CliAdapter({
        hostId: 'notebook',
        cli,
        root,
        t3Home,
        mcp,
        fenced: testFenced,
        now: clock.now,
        sleep: clock.sleep,
        goneBackoffMs: [10, 10],
        // A home of its own, so no test fingerprints the global config of the machine it runs on.
        userHome: path.join(dir, 'home'),
        ...overrides,
      }),
    state: (change) =>
      change ? updateState(stateFile, change) : updateState(stateFile, () => undefined),
    job: (overrides = {}) => ({
      jobId: '01JJOB0000000000000000000A',
      runId: '01JRUN0000000000000000000A',
      hostId: 'notebook',
      prompt: { slug: 'tulip-bloom', version: 1 },
      mode: 'agentic',
      message: 'Make a tulip.\nWrite index.html.',
      target: {
        providerInstanceId: 'claudeAgent_claude_3',
        model: 'claude-haiku-5-5',
        options: { effort: 'low' },
      },
      threadId: null,
      threadLink: null,
      ...overrides,
    }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
