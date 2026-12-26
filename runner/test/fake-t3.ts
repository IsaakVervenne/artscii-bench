// A fake `t3` CLI for the adapter's tests: `node fake-t3.ts <args>`, with its state in the JSON file named by
// FAKE_T3_STATE (fake-t3-state.ts). It answers like the recorded nightly CLI: the same JSON shapes
// (taken from fixtures/), the same messages on stderr, the same exit codes, and flags only before positionals.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  fixture,
  lockState,
  readState,
  writeState,
  type FakeState,
  type FakeThreadRecord,
} from './fake-t3-state.ts';

const stateFile = process.env.FAKE_T3_STATE;
if (!stateFile) {
  process.stderr.write('FAKE_T3_STATE is not set\n');
  process.exit(3);
}

const argv = process.argv.slice(2);
const stdin = argv.at(-1) === '-' ? readFileSync(0, 'utf8') : '';
// Held from the read to the write in finish(): runner slots run several fakes at once.
const unlock = lockState(stateFile);
process.once('exit', unlock);
const state = readState(stateFile);
state.calls.push({ args: argv, stdin });

function finish(code: number, out?: unknown, err?: string): never {
  writeState(stateFile!, state);
  unlock();
  if (out !== undefined)
    process.stdout.write(typeof out === 'string' ? out : JSON.stringify(out, null, 2));
  if (err) process.stderr.write(`${err}\n`);
  process.exit(code);
}

const VALUE_FLAGS = new Set([
  '--provider',
  '--model',
  '--option',
  '--title',
  '--project',
  '--base-dir',
  '--messages',
]);
const BOOL_FLAGS = new Set(['--json', '--wait']);

function parse(args: string[]): { flags: Record<string, string[]>; positionals: string[] } {
  const flags: Record<string, string[]> = {};
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith('--')) {
      if (positionals.length > 0 && a !== '-') finish(1, undefined, `Unrecognized flag: ${a}`);
      if (VALUE_FLAGS.has(a)) (flags[a] ??= []).push(args[++i] ?? '');
      else if (BOOL_FLAGS.has(a)) flags[a] = ['true'];
      else finish(1, undefined, `Unrecognized flag: ${a}`);
    } else positionals.push(a);
  }
  return { flags, positionals };
}

const norm = (p: string) => path.resolve(p).toLowerCase();

function projectFor(p: string): FakeState['projects'][number] | undefined {
  const target = norm(p);
  return state.projects
    .filter((x) => target === norm(x.path) || target.startsWith(norm(x.path) + path.sep))
    .sort((a, b) => b.path.length - a.path.length)[0];
}

const template = fixture<{ stdout: { thread: Record<string, unknown> } }>('thread-show-claude')
  .stdout.thread;

function runIdOf(threadId: string, ordinal: number): string {
  return `run:thread:${encodeURIComponent(threadId)}:ordinal:${ordinal}`;
}

/** Advances a running turn by one poll; ends it when its polls are used up. */
function poll(rec: FakeThreadRecord): void {
  const t = rec.thread;
  if (t.activeRunId === null) {
    // The background task ends and T3 starts a run itself; an interrupt (status `interrupted`) stops that.
    const next = rec.script.continueWith;
    if (!next || t.status !== 'waiting') return;
    const waiting = rec.script.waitingPolls ?? 1;
    if (waiting > 0) {
      rec.script.waitingPolls = waiting - 1;
      return;
    }
    const ordinal = Number(t.runCount) + 1;
    const runId = runIdOf(String(t.threadId), ordinal);
    Object.assign(t, {
      runCount: ordinal,
      latestRunId: runId,
      activeRunId: runId,
      status: 'running',
      pendingBackgroundTasks: [],
    });
    rec.script = structuredClone(next);
    return;
  }
  if (rec.script.runningPolls > 0) {
    rec.script.runningPolls--;
    t.status = 'running';
    t.pendingRequestCount = rec.script.pendingRequests ?? 0;
    return;
  }
  for (const [rel, content] of Object.entries(rec.script.files ?? {})) {
    const file = path.join(rec.projectPath, ...rel.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content, 'utf8');
  }
  if (rec.script.reply !== undefined) {
    rec.messages.push({ role: 'assistant', runId: String(t.latestRunId), text: rec.script.reply });
  }
  if (rec.script.continueWith) {
    // Run 01M90WSXQPZZVMBHADPF6Y8AA1's thread was `waiting` with a task pending. No entry was recorded, so
    // this one's shape is made up; the runner only counts them.
    t.status = 'waiting';
    t.pendingBackgroundTasks = [{ id: 'background-task-1', kind: 'shell' }];
  } else {
    t.status = rec.script.endStatus ?? 'completed';
    if (rec.script.leftRunning) t.pendingBackgroundTasks = rec.script.leftRunning;
  }
  t.activeRunId = null;
  t.pendingRequestCount = 0;
  t.updatedAt = new Date().toISOString();
}

function listEntry(t: Record<string, unknown>): Record<string, unknown> {
  // `thread list` leaves out activeRunId, archived and the counters, as recorded in fixtures/thread-list.json.
  const rest = { ...t };
  for (const key of ['activeRunId', 'archived', 'runCount', 'pendingRequestCount'])
    delete rest[key];
  return rest;
}

function main(s: FakeState): void {
  if (argv[0] === '--version') finish(0, `${s.version}\n`);
  if (s.down) {
    finish(1, undefined, 'No running T3 Code server uses <HOME>\\.t3. Start T3 Code, then retry.');
  }
  const [group, command, ...rest] = argv;
  const { flags, positionals } = parse(rest);

  if (group === 'project' && command === 'add') {
    const folder = positionals[0];
    if (!folder) finish(1, undefined, 'Missing argument <path>');
    if (s.projects.some((p) => norm(p.path) === norm(folder))) {
      finish(
        1,
        undefined,
        `[00:00:00.000] ERROR: ProjectAlreadyExistsError: An active project already exists for '${folder}'.\n    at projectAddMutation (file:///fake)`,
      );
    }
    const id = randomUUID();
    s.projects.push({ id, path: folder, title: flags['--title']?.[0] ?? path.basename(folder) });
    finish(0, `Added project ${id} (${flags['--title']?.[0] ?? ''}) at ${folder}.\n`);
  }

  if (group !== 'thread') finish(1, undefined, `Unknown command ${group ?? ''}`);

  if (command === 'list') {
    const where = flags['--project']?.[0] ?? process.cwd();
    const project = projectFor(where);
    if (!project) {
      finish(
        1,
        undefined,
        `No T3 Code project matches '${where}'. Pass a project id or a path inside a project.`,
      );
    }
    const threads = s.threads
      .filter((r) => r.thread.projectId === project.id && r.thread.archived !== true)
      .map((r) => listEntry(r.thread))
      .reverse();
    finish(0, threads);
  }

  if (command === 'show') {
    const id = positionals[0] ?? '';
    const rec = s.threads.find((r) => r.thread.threadId === id);
    if (!rec || s.goneShows > 0) {
      if (s.goneShows > 0) s.goneShows--;
      finish(
        1,
        undefined,
        `Thread ${id} is no longer available. Thread ids belong to one environment: for a thread on a linked one, find it with \`t3_environment_links\` and pass its \`environmentId\` to a tool that takes one.`,
      );
    }
    poll(rec);
    // Like T3: only the latest `--messages` messages, 10 unless the flag says otherwise.
    const count = Number(flags['--messages']?.[0] ?? 10);
    const messages = count > 0 ? rec.messages.slice(-count) : [];
    finish(0, { thread: rec.thread, messages, error: null });
  }

  if (command === 'start') {
    if (positionals.length !== 2 || positionals[1] !== '-')
      finish(1, undefined, 'Usage: t3 thread start [flags] <project> <message>');
    const project = projectFor(positionals[0]!);
    if (!project) finish(1, undefined, `No T3 Code project matches '${positionals[0]}'.`);
    const threadId = `mcp:${randomUUID()}`;
    const runId = runIdOf(threadId, 1);
    const at = new Date().toISOString();
    const thread = {
      ...structuredClone(template),
      threadId,
      projectId: project.id,
      title: flags['--title']?.[0] ?? 'New thread',
      link: `https://app.t3.codes/threads/<environment-id>/${encodeURIComponent(threadId)}`,
      status: 'starting',
      latestRunId: runId,
      activeRunId: runId,
      providerInstanceId: flags['--provider']?.[0] ?? 'claudeAgent',
      model: flags['--model']?.[0] ?? 'claude-opus-5-5',
      options: flags['--option'] ?? [],
      runCount: 1,
      pendingRequestCount: 0,
      archived: false,
      createdAt: at,
      updatedAt: at,
    };
    s.threads.push({
      thread,
      messages: [{ role: 'user', runId, text: stdin }],
      projectPath: project.path,
      script: structuredClone(s.nextScript),
    });
    finish(0, { threadId, projectId: project.id, runId });
  }

  if (command === 'send') {
    const id = positionals[0] ?? '';
    const rec = s.threads.find((r) => r.thread.threadId === id);
    if (!rec) finish(1, undefined, `Thread ${id} is no longer available.`);
    // As the real CLI answered on 2026-11-27.
    if (rec.thread.archived === true)
      finish(1, undefined, `Thread ${id} is archived and cannot receive messages.`);
    const ordinal = Number(rec.thread.runCount) + 1;
    const runId = runIdOf(id, ordinal);
    Object.assign(rec.thread, {
      runCount: ordinal,
      latestRunId: runId,
      activeRunId: runId,
      status: 'starting',
    });
    rec.messages.push({ role: 'user', runId, text: stdin });
    rec.script = structuredClone(s.nextScript);
    finish(0, { threadId: id, runId });
  }

  finish(1, undefined, `Unknown command thread ${command ?? ''}`);
}

// Last, so every const above is initialised before main reads it.
if (state.hang) {
  writeState(stateFile, state);
  unlock();
  setInterval(() => undefined, 1000);
} else {
  main(state);
}
