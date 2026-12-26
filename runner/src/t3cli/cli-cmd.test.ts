// The `t3.cmd` path on Windows: Node runs a .cmd only through cmd.exe, so every argument goes on one quoted
// command line (cli.ts). These tests spawn a real .cmd shaped like T3's launcher (`... %*`) and check that a
// hostile title, model or option either arrives byte for byte or is refused before anything runs, and that the
// prompt never touches the command line.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createT3Cli, type StartThreadArgs } from './cli.ts';
import { T3CliError } from './errors.ts';

const ECHO = `import { readFileSync, writeFileSync } from 'node:fs';
const stdin = process.argv.at(-1) === '-' ? readFileSync(0, 'utf8') : '';
writeFileSync(process.env.ECHO_OUT, JSON.stringify({ args: process.argv.slice(2), stdin }));
process.stdout.write(JSON.stringify({ threadId: 't', projectId: 'p', runId: 'r' }));
`;

// Module level, because the it.each table below is built before beforeEach runs.
const canary = path.join(os.tmpdir(), `artscii-cmd-pwned-${process.pid}.txt`);

describe.runIf(process.platform === 'win32')('t3.cmd command line', { timeout: 30_000 }, () => {
  let dir: string;
  let out: string;
  let cmd: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'artscii-cmd-'));
    out = path.join(dir, 'echo.json');
    rmSync(canary, { recursive: true, force: true });
    writeFileSync(path.join(dir, 'echo.mjs'), ECHO);
    cmd = path.join(dir, 't3.cmd');
    writeFileSync(
      cmd,
      [
        '@echo off',
        'setlocal EnableExtensions DisableDelayedExpansion',
        `"${process.execPath}" "${path.join(dir, 'echo.mjs')}" %*`,
        'exit /b %ERRORLEVEL%',
        '',
      ].join('\r\n'),
    );
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const cliFor = (baseDir: string | null = null) =>
    createT3Cli({ command: cmd, baseDir, env: { ...process.env, ECHO_OUT: out } });
  const echoed = () => JSON.parse(readFileSync(out, 'utf8')) as { args: string[]; stdin: string };

  const base = (over: Partial<StartThreadArgs> = {}): StartThreadArgs => ({
    provider: 'claudeAgent',
    model: 'claude-haiku-5-5',
    options: {},
    title: 'ArtSCII 01ABC demo@v1',
    project: path.join(dir, 'runs', '01ABC'),
    message: 'hi',
    ...over,
  });

  it('passes a prompt full of shell syntax on stdin, never on the command line', async () => {
    const message = `" & echo pwned > "${canary}" & rem %PATH% !x! ^ | < > \r\n"`;
    await cliFor().startThread(base({ message }));
    const { args, stdin } = echoed();
    expect(stdin).toBe(message);
    expect(args.join(' ')).not.toContain('pwned');
    expect(existsSync(canary)).toBe(false);
  });

  it('passes spaces, parentheses, quotes-free punctuation and unicode byte for byte', async () => {
    const title = "ArtSCII 01ABC (it's) a; b, c = d @ é ✓ [x] {y} ~ `z` $HOME";
    await cliFor().startThread(base({ title, options: { effort: 'low' } }));
    const { args } = echoed();
    expect(args[args.indexOf('--title') + 1]).toBe(title);
    expect(args).toContain('effort=low');
    expect(args.slice(-2)).toEqual([base().project, '-']);
  });

  it.each([
    ['a title that closes the quote', { title: `x" & echo pwned > "${canary}` }],
    // Only `"` and `&`, so this case alone proves the quote check: without it, cmd.exe runs the mkdir.
    ['a title that closes the quote to run mkdir', { title: `x" & mkdir "${canary}` }],
    ['a model with %VAR%', { model: 'claude-%PATH%' }],
    ['an option with &', { options: { effort: `low & echo pwned > ${canary}` } }],
    ['a title with !', { title: 'x !PATH! y' }],
    ['a title with a newline', { title: 'x\r\necho pwned' }],
  ])('refuses %s before spawning anything', async (_name, over) => {
    await expect(cliFor().startThread(base(over))).rejects.toBeInstanceOf(T3CliError);
    expect(existsSync(out)).toBe(false);
    expect(existsSync(canary)).toBe(false);
  });

  it('keeps a trailing backslash from swallowing the next argument', async () => {
    // T3_BASE_DIR="C:\Users\me\.t3\" is a natural spelling; `"...\"` would read as an escaped quote.
    const baseDir = path.join(dir, 'home') + path.sep;
    mkdirSync(path.join(baseDir, 'userdata'), { recursive: true });
    await cliFor(baseDir).startThread(base());
    const { args } = echoed();
    expect(args[args.indexOf('--base-dir') + 1]).toBe(baseDir);
    expect(args.slice(-2)).toEqual([base().project, '-']);
  });
});
