// Contract tests against what the nightly CLI printed when recorded (runner/test/fixtures/). If a nightly changes a
// shape or a message the runner depends on, re-record the fixtures and this test says which.
import { describe, expect, it } from 'vitest';
import { fixture } from '../../test/fake-t3-state.ts';
import { createT3Cli, resolveBaseDir, resolveCliPath } from './cli.ts';
import { T3CliError, T3NotReadyError, ThreadGoneError } from './errors.ts';
import {
  threadListSchema,
  threadSendSchema,
  threadShowSchema,
  threadStartSchema,
} from './schemas.ts';

interface Recording {
  command: string[];
  exitCode: number;
  stdout: unknown;
  stderr: string | null;
}

const rec = (name: string) => fixture<Recording>(name);

/** A CLI whose one command replays a recording: same stdout, stderr and exit code. */
function replay(r: Recording) {
  const out = typeof r.stdout === 'string' ? r.stdout : JSON.stringify(r.stdout);
  return createT3Cli({
    command: process.execPath,
    prefixArgs: [
      '-e',
      'process.stdout.write(process.env.FIX_OUT);process.stderr.write(process.env.FIX_ERR);process.exitCode=Number(process.env.FIX_CODE)',
      '--',
    ],
    env: { ...process.env, FIX_OUT: out, FIX_ERR: r.stderr ?? '', FIX_CODE: String(r.exitCode) },
  });
}

describe('CLI contract (recorded fixtures)', () => {
  it('thread show parses for a finished, a pending and an interrupted thread', () => {
    for (const name of [
      'thread-show-claude',
      'thread-show-ag',
      'thread-show-approval-pending',
      'thread-show-approval-after-interrupt',
    ]) {
      const parsed = threadShowSchema.parse(rec(name).stdout);
      expect(parsed.thread.threadId).toMatch(/^mcp:/);
    }
    const done = threadShowSchema.parse(rec('thread-show-claude').stdout).thread;
    // The done signal: activeRunId null; settled stays false after a completed turn (ADR 0001).
    expect(done).toMatchObject({ activeRunId: null, status: 'completed', settled: false });
    const pending = threadShowSchema.parse(rec('thread-show-approval-pending').stdout).thread;
    expect(pending.pendingRequestCount).toBe(1);
    expect(pending.activeRunId).not.toBeNull();
    const stopped = threadShowSchema.parse(
      rec('thread-show-approval-after-interrupt').stdout,
    ).thread;
    expect(stopped).toMatchObject({
      status: 'interrupted',
      activeRunId: null,
      pendingRequestCount: 0,
    });
  });

  it('thread list, start and send parse', () => {
    const list = threadListSchema.parse(rec('thread-list').stdout);
    expect(list.length).toBeGreaterThan(0);
    expect(list[0]).not.toHaveProperty('activeRunId');
    for (const name of ['thread-start-claude', 'thread-start-ag']) {
      const r = rec(name);
      expect(threadStartSchema.parse(r.stdout).runId).toContain(':ordinal:1');
      // Flags before the positionals, the prompt on stdin.
      expect(r.command.slice(-2)[1]).toBe('-');
      expect(r.command.findIndex((a) => a.startsWith('--'))).toBeLessThan(r.command.length - 2);
    }
    for (const name of [
      'thread-send-image-claude',
      'thread-send-image-ag',
      'thread-send-approval',
    ]) {
      expect(threadSendSchema.parse(rec(name).stdout).threadId).toMatch(/^mcp:/);
    }
  });

  it('the wrapper reads a recorded show and list', async () => {
    const show = await replay(rec('thread-show-claude')).showThread(
      'mcp:4f3e19c4-8834-452c-80b9-74d9a994e404',
    );
    expect(show.messages.at(-1)?.role).toBe('assistant');
    const list = await replay(rec('thread-list')).listThreads('x');
    expect(list?.length).toBe(3);
  });

  it('a closed T3 (no server for the data dir) is "not ready", not "gone"', async () => {
    const err = await replay(rec('basedir-empty'))
      .listThreads('x')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(T3NotReadyError);
  });

  it('sorts the messages checked on Windows on 2026-11-27', async () => {
    const gone: Recording = {
      command: [],
      exitCode: 1,
      stdout: '',
      stderr: 'Thread mcp:x is no longer available. Thread ids belong to one environment: ...',
    };
    await expect(replay(gone).showThread('mcp:x')).rejects.toBeInstanceOf(ThreadGoneError);
    const noProject: Recording = {
      command: [],
      exitCode: 1,
      stdout: '',
      stderr: "No T3 Code project matches 'C:\\x'. Pass a project id or a path inside a project.",
    };
    expect(await replay(noProject).listThreads('C:\\x')).toBeNull();
    const exists: Recording = {
      command: [],
      exitCode: 1,
      stdout: '',
      stderr:
        "[23:37:53.417] ERROR: ProjectAlreadyExistsError: An active project already exists for 'C:\\x'.\n    at x",
    };
    expect(await replay(exists).addProject('C:\\x', 't')).toBe('exists');
    const added: Recording = { ...rec('project-add'), stderr: '' };
    expect(await replay(added).addProject('C:\\x', 't')).toBe('added');
    // T3 takes no message for an archived thread.
    const archived: Recording = {
      command: [],
      exitCode: 1,
      stdout: '',
      stderr: 'Thread mcp:x is archived and cannot receive messages.',
    };
    await expect(replay(archived).sendMessage('mcp:x', 'hi')).rejects.toThrow(
      /is archived, and T3 takes no message/,
    );
    const garbage: Recording = { command: [], exitCode: 0, stdout: 'not json', stderr: '' };
    await expect(replay(garbage).showThread('mcp:x')).rejects.toBeInstanceOf(T3CliError);
  });

  it('the CLI path falls back per platform, and --base-dir must hold a T3 data dir', () => {
    expect(resolveCliPath(undefined, 'win32', 'C:\\Users\\u')).toBe(
      'C:\\Users\\u\\.t3\\bin\\t3.cmd',
    );
    expect(resolveCliPath(undefined, 'linux', '/home/u')).toBe('/home/u/.local/bin/t3');
    expect(resolveCliPath(' /opt/t3 ', 'linux', '/home/u')).toBe('/opt/t3');
    expect(resolveBaseDir(undefined)).toBeNull();
    expect(() => resolveBaseDir('/definitely/not/a/t3/home')).toThrow(/no T3 data dir/);
  });
});
