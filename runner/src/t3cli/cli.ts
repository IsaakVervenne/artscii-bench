// A thin wrapper around the nightly `t3` CLI (ADR 0001): one spawn per command, JSON on stdout, the prompt on
// stdin, flags before the positionals. It sorts every failure into T3NotReadyError (try again later),
// ThreadGoneError (T3 answered: no such thread) or T3CliError (refused or unreadable), so callers never have to
// read stderr themselves.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { z } from 'zod';
import { T3CliError, T3NotReadyError, ThreadGoneError } from './errors.ts';
import {
  threadListSchema,
  threadSendSchema,
  threadShowSchema,
  threadStartSchema,
  type T3ThreadListEntry,
  type T3ThreadShow,
} from './schemas.ts';

/** Default per command. `start` and `send` return within a second without `--wait`; `show` takes under one. */
export const CLI_TIMEOUT_MS = 30_000;

/**
 * How many of the latest messages `thread show` returns. T3's default is 10, too few for a turn that T3 continued
 * after a background task: the run that the runner's message started would drop out of the list, and its
 * later runs could no longer be told from someone else's (turn-runs.ts). A turn far past this many messages still
 * loses its first ones, which only costs the later runs' metrics, never a wrong answer.
 */
export const SHOW_MESSAGES = 500;

export interface CliResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface T3CliOptions {
  /** The executable: `t3.cmd`, `t3`, or `node` with `prefixArgs` (the fake CLI in tests). */
  command: string;
  prefixArgs?: string[];
  /** `--base-dir`, only when configured (ADR 0001); checked by `resolveBaseDir`. */
  baseDir?: string | null;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface StartThreadArgs {
  provider: string;
  model: string;
  options: Record<string, string>;
  title: string;
  /** The run folder, which is the project root of the run's own T3 project. */
  project: string;
  message: string;
}

export interface T3Cli {
  readonly command: string;
  version(timeoutMs?: number): Promise<string>;
  /** Null when no T3 project matches `project`: then it holds no threads either. */
  listThreads(project: string, timeoutMs?: number): Promise<T3ThreadListEntry[] | null>;
  showThread(threadId: string): Promise<T3ThreadShow>;
  startThread(
    args: StartThreadArgs,
  ): Promise<{ threadId: string; projectId: string; runId: string }>;
  sendMessage(threadId: string, message: string): Promise<{ threadId: string; runId: string }>;
  /** `exists` when T3 already has an active project at that path. */
  addProject(folder: string, title: string): Promise<'added' | 'exists'>;
}

/**
 * The CLI path (ADR 0001): a configured path wins, else `~/.t3/bin/t3.cmd` on Windows and `~/.local/bin/t3` on
 * Linux service hosts. `t3` is not assumed to be on PATH: it often is not.
 */
export function resolveCliPath(
  configured: string | undefined,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  const trimmed = configured?.trim();
  if (trimmed) return trimmed;
  return platform === 'win32'
    ? path.win32.join(home, '.t3', 'bin', 't3.cmd')
    : path.posix.join(home, '.local', 'bin', 't3');
}

/**
 * `--base-dir` only after checking that the folder already holds a T3 data dir: pointed at any other folder,
 * the CLI first creates a fresh data dir there and then fails (`basedir-empty`).
 */
export function resolveBaseDir(configured: string | undefined): string | null {
  const trimmed = configured?.trim();
  if (!trimmed) return null;
  if (!existsSync(path.join(trimmed, 'userdata'))) {
    throw new Error(
      `T3_BASE_DIR is ${trimmed}, which holds no T3 data dir (no userdata folder). Point it at the folder T3 ` +
        'uses (T3CODE_HOME, usually ~/.t3), or leave it unset.',
    );
  }
  return trimmed;
}

// cmd.exe expands these even inside double quotes, so an argument holding one could run something else. The
// runner's arguments (ids, slugs, option values, its own folder paths) never need them; prompts go on stdin.
const CMD_UNSAFE = /["%^&|<>!\r\n]/;

function quoteForCmd(arg: string): string {
  if (CMD_UNSAFE.test(arg)) {
    throw new T3CliError(
      `Refusing to pass ${JSON.stringify(arg)} to t3.cmd: it holds a character cmd.exe would interpret.`,
      null,
      '',
    );
  }
  // Backslashes before the closing quote would escape it for the program's own argv parser (the MSVC rules
  // that Node and Electron follow), so `"C:\dir\"` would swallow the next argument; doubled, they stay literal.
  return `"${arg.replace(/(\\+)$/, '$1$1')}"`;
}

const NOT_READY = [
  /No running T3 Code server/i,
  /has moved or been removed/i,
  /ECONNREFUSED/i,
  /server is (?:starting|not ready)/i,
];
const GONE = /is no longer available/i;
/** Checked 2026-11-27: `send` to an archived thread exits 1 with this; it has to be unarchived first. */
const ARCHIVED = /is archived and cannot receive messages/i;
const NO_PROJECT = /No T3 Code project matches/i;
const PROJECT_EXISTS = /ProjectAlreadyExistsError|An active project already exists/i;

/** The last meaningful stderr line, without a stack trace, for messages. */
function firstLine(stderr: string): string {
  const line = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !l.startsWith('at '));
  return (line ?? '').replace(/^\[[\d:.]+\]\s*ERROR\s*\([^)]*\):\s*/, '').slice(0, 500);
}

export function createT3Cli(options: T3CliOptions): T3Cli {
  const { command } = options;
  const prefix = options.prefixArgs ?? [];
  const baseDir = options.baseDir ?? null;
  const defaultTimeout = options.timeoutMs ?? CLI_TIMEOUT_MS;
  const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command);

  function run(args: string[], stdin: string | null, timeoutMs: number): Promise<CliResult> {
    const full = [...prefix, ...args];
    // Node refuses to spawn a .cmd without a shell (CVE-2024-27980); every argument is quoted and checked.
    // One command line, because Node 24 deprecates passing arguments next to `shell: true` (DEP0190). Built
    // before spawning, so a refused argument throws T3CliError and nothing runs.
    const line = useShell ? [command, ...full].map(quoteForCmd).join(' ') : null;
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = line
          ? spawn(line, {
              shell: true,
              windowsHide: true,
              env: options.env ?? process.env,
            })
          : spawn(command, full, { windowsHide: true, env: options.env ?? process.env });
      } catch (err) {
        reject(err);
        return;
      }
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
      child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
      const timer = setTimeout(() => {
        timedOut = true;
        // A shell's child survives killing the shell on Windows; taskkill /T takes the whole tree.
        if (process.platform === 'win32' && child.pid !== undefined) {
          spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true });
        } else {
          child.kill('SIGKILL');
        }
      }, timeoutMs);
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ exitCode: code, stdout, stderr, timedOut });
      });
      child.stdin.on('error', () => {
        // The CLI may exit before reading stdin (a bad flag); the exit code says what happened.
      });
      child.stdin.end(stdin ?? '');
    });
  }

  async function exec(
    args: string[],
    opts: { stdin?: string; timeoutMs?: number; threadId?: string } = {},
  ): Promise<CliResult> {
    const timeoutMs = opts.timeoutMs ?? defaultTimeout;
    let result: CliResult;
    try {
      result = await run(args, opts.stdin ?? null, timeoutMs);
    } catch (err) {
      // A refused argument: retrying cannot help, so it must not look like T3 being down.
      if (err instanceof T3CliError) throw err;
      const code = (err as NodeJS.ErrnoException).code;
      const hint =
        code === 'ENOENT'
          ? `The t3 CLI was not found at ${command}. Set T3_CLI to its path (on Windows usually ~/.t3/bin/t3.cmd).`
          : `The t3 CLI at ${command} could not run (${code ?? String(err)}).`;
      throw new T3NotReadyError(hint, { cause: err });
    }
    if (result.timedOut) {
      throw new T3NotReadyError(
        `\`t3 ${args.slice(0, 2).join(' ')}\` did not answer within ${Math.round(timeoutMs / 1000)} s. Check that T3 ` +
          'Code is running on this host.',
      );
    }
    if (result.exitCode !== 0) {
      const text = `${result.stderr}\n${result.stdout}`;
      if (NOT_READY.some((re) => re.test(text)) || result.exitCode === 127) {
        throw new T3NotReadyError(
          `T3 is not answering: ${firstLine(text) || `exit ${result.exitCode}`}`,
        );
      }
      if (opts.threadId !== undefined && GONE.test(text)) {
        throw new ThreadGoneError(
          opts.threadId,
          `T3 says thread ${opts.threadId} is no longer available.`,
        );
      }
      if (opts.threadId !== undefined && ARCHIVED.test(text)) {
        throw new T3CliError(
          `Thread ${opts.threadId} is archived, and T3 takes no message for an archived thread. Unarchive it ` +
            'in T3, or set up the /mcp sign-in so the runner unarchives it itself.',
          result.exitCode,
          result.stderr,
        );
      }
    }
    return result;
  }

  function withBaseDir(args: string[]): string[] {
    return baseDir ? [...args, '--base-dir', baseDir] : args;
  }

  function parse<T>(schema: z.ZodType<T>, result: CliResult, what: string): T {
    if (result.exitCode !== 0) {
      throw new T3CliError(
        `\`t3 ${what}\` failed (exit ${result.exitCode}): ${firstLine(result.stderr || result.stdout)}`,
        result.exitCode,
        result.stderr,
      );
    }
    let json: unknown;
    try {
      json = JSON.parse(result.stdout);
    } catch {
      throw new T3CliError(
        `\`t3 ${what}\` printed no JSON; the CLI may have changed (run \`t3 --version\`).`,
        result.exitCode,
        result.stderr,
      );
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new T3CliError(
        `\`t3 ${what}\` printed JSON this version of ArtSCII cannot read (${issue?.path.join('.') ?? ''}: ` +
          `${issue?.message ?? 'invalid'}); the CLI may have changed.`,
        result.exitCode,
        result.stderr,
      );
    }
    return parsed.data;
  }

  return {
    command,

    async version(timeoutMs) {
      const result = await exec(['--version'], timeoutMs === undefined ? {} : { timeoutMs });
      if (result.exitCode !== 0) {
        throw new T3CliError(
          `\`t3 --version\` failed (exit ${result.exitCode}).`,
          result.exitCode,
          result.stderr,
        );
      }
      return result.stdout.trim();
    },

    async listThreads(project, timeoutMs) {
      const result = await exec(
        withBaseDir(['thread', 'list', '--project', project, '--json']),
        timeoutMs === undefined ? {} : { timeoutMs },
      );
      if (result.exitCode !== 0 && NO_PROJECT.test(`${result.stderr}\n${result.stdout}`))
        return null;
      return parse(threadListSchema, result, 'thread list');
    },

    async showThread(threadId) {
      const result = await exec(
        withBaseDir(['thread', 'show', '--json', '--messages', String(SHOW_MESSAGES), threadId]),
        { threadId },
      );
      return parse(threadShowSchema, result, 'thread show');
    },

    async startThread(a) {
      const flags = ['--provider', a.provider, '--model', a.model];
      for (const [id, value] of Object.entries(a.options)) flags.push('--option', `${id}=${value}`);
      flags.push('--title', a.title, '--json');
      // Flags before the positionals: after them the CLI fails with "Unrecognized flag".
      const args = withBaseDir(['thread', 'start', ...flags]);
      const result = await exec([...args, a.project, '-'], { stdin: a.message });
      return parse(threadStartSchema, result, 'thread start');
    },

    async sendMessage(threadId, message) {
      const result = await exec(withBaseDir(['thread', 'send', '--json']).concat(threadId, '-'), {
        stdin: message,
        threadId,
      });
      return parse(threadSendSchema, result, 'thread send');
    },

    async addProject(folder, title) {
      const result = await exec(withBaseDir(['project', 'add', '--title', title]).concat(folder));
      if (result.exitCode === 0) return 'added';
      if (PROJECT_EXISTS.test(`${result.stderr}\n${result.stdout}`)) return 'exists';
      throw new T3CliError(
        `\`t3 project add\` failed (exit ${result.exitCode}): ${firstLine(result.stderr || result.stdout)}`,
        result.exitCode,
        result.stderr,
      );
    },
  };
}
