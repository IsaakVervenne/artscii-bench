import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RUNNER_SLOTS,
  loadRunnerConfig,
  MAX_RUNNER_SLOTS,
  parseRunnerSlots,
  RUNNER_REPO_ROOT,
} from './config.ts';

const CONFIG = pathToFileURL(path.join(import.meta.dirname, 'config.ts')).href;

/** The runner root `loadRunnerConfig` picks in a Node process started in `cwd`, as the npm scripts start them. */
function runnerRootFrom(cwd: string, value: string): string {
  const script =
    'const { loadRunnerConfig } = await import(process.argv[1]);' +
    `console.log(loadRunnerConfig({ ARTSCII_RUNNER_ROOT: ${JSON.stringify(value)}, ARTSCII_RUNNER_HOST_ID: 'test' }).runnerRoot);`;
  return execFileSync(process.execPath, ['--input-type=module', '-e', script, CONFIG], {
    cwd,
    encoding: 'utf8',
  }).trim();
}

describe('runner config', () => {
  it('points at the repo root', () => {
    expect(existsSync(path.join(RUNNER_REPO_ROOT, 'package-lock.json'))).toBe(true);
    expect(existsSync(path.join(RUNNER_REPO_ROOT, 'runner', 'package.json'))).toBe(true);
  });

  // The server runs from apps/server, `npm run mcp-signin -w @artscii/runner` from runner/. Against the
  // current folder, the sign-in wrote its credential where the server never looked.
  it(
    'resolves a relative ARTSCII_RUNNER_ROOT to one folder for the server and for mcp-signin',
    { timeout: 30_000 },
    () => {
      const expected = path.resolve(RUNNER_REPO_ROOT, '../artscii-runner-test');
      expect(
        runnerRootFrom(path.join(RUNNER_REPO_ROOT, 'apps', 'server'), '../artscii-runner-test'),
      ).toBe(expected);
      expect(runnerRootFrom(path.join(RUNNER_REPO_ROOT, 'runner'), '../artscii-runner-test')).toBe(
        expected,
      );
    },
  );

  it('keeps an absolute ARTSCII_RUNNER_ROOT as it is', () => {
    const absolute = path.resolve(RUNNER_REPO_ROOT, '..', 'elsewhere', 'runner-root');
    const config = loadRunnerConfig({
      ARTSCII_RUNNER_ROOT: absolute,
      ARTSCII_RUNNER_HOST_ID: 'test',
    });
    expect(config.runnerRoot).toBe(absolute);
    expect(config.mcpCredentialFile.startsWith(absolute)).toBe(true);
  });

  it("refuses a host id with the fake launcher's prefix, so a real run never passes for a fake one", () => {
    expect(() => loadRunnerConfig({ ARTSCII_RUNNER_HOST_ID: 'fake-notebook' })).toThrow(
      'kept for the fake launcher',
    );
  });

  // How many turns one runner drives at once.
  it('reads ARTSCII_RUNNER_SLOTS, with a default and an upper bound', () => {
    expect(loadRunnerConfig({ ARTSCII_RUNNER_HOST_ID: 'test' }).slots).toBe(DEFAULT_RUNNER_SLOTS);
    expect(
      loadRunnerConfig({ ARTSCII_RUNNER_HOST_ID: 'test', ARTSCII_RUNNER_SLOTS: ' 1 ' }).slots,
    ).toBe(1);
    expect(parseRunnerSlots(String(MAX_RUNNER_SLOTS))).toBe(MAX_RUNNER_SLOTS);
    expect(parseRunnerSlots('')).toBe(DEFAULT_RUNNER_SLOTS);
    for (const bad of ['0', String(MAX_RUNNER_SLOTS + 1), '2.5', '-1', 'two', '1e1']) {
      expect(() => parseRunnerSlots(bad)).toThrow(/ARTSCII_RUNNER_SLOTS .* from 1 to 8/);
    }
  });
});
