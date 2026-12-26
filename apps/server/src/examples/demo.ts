// `npm run demo`: the app with the example pieces, in a data folder of its own so they never mix with real runs.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { REPO_ROOT } from '../config.ts';
import { openDatabase } from '../db/database.ts';
import { runMigrations } from '../db/migrate.ts';
import { loadOutputConfig } from '../outputs/config.ts';
import { importPrompts } from '../prompts/import.ts';
import { importRubrics } from '../scores/import.ts';
import { loadExamples } from './load.ts';
import { takenPorts } from './ports.ts';

const loadOnly = process.argv.includes('--load-only');
const port = (name: string, fallback: number) => Number(process.env[name]) || fallback;
const ports = {
  PORT: port('PORT', 8787),
  RENDER_PORT: port('RENDER_PORT', 8788),
  UI_PORT: port('UI_PORT', 5173),
};
// With PORT taken, the demo's own server cannot start, and its page and capture worker would work on whatever ArtSCII
// is already running there: real runs instead of the examples.
const taken = loadOnly ? [] : await takenPorts(ports);
if (taken.length > 0) {
  console.error(
    `Something else already uses ${taken.join(' and ')}. If that is ArtSCII, stop it first; otherwise set other ports in .env.`,
  );
  process.exit(1);
}

const dataDir = path.join(REPO_ROOT, 'data', 'demo');
const db = openDatabase(dataDir);
runMigrations(db);
importPrompts(db);
importRubrics(db);
const added = loadExamples({ db, dataDir, maxOutputBytes: loadOutputConfig({}).maxBytes });
db.close();
console.log(
  added > 0
    ? `Added ${added} example pieces to ${dataDir}.`
    : `Using the demo data in ${dataDir}. Delete that folder to start over.`,
);
if (loadOnly) process.exit(0);

// The rest is `npm run dev` on that folder. What is set here wins over .env, so nothing in it points the demo at
// another server or starts the T3 runner. One command string, because a shell is needed on Windows to run npm.cmd.
const windows = process.platform === 'win32';
const child = spawn('npm run dev', {
  cwd: REPO_ROOT,
  env: {
    ...process.env,
    DATA_DIR: dataDir,
    ARTSCII_CAPTURE_SERVER: `http://127.0.0.1:${ports.PORT}`,
    ARTSCII_CAPTURE_RENDER_ORIGIN: `http://127.0.0.1:${ports.RENDER_PORT}`,
    ARTSCII_T3_RUNNER: '0',
  },
  shell: true,
  stdio: 'inherit',
  // A process group of its own, so one signal reaches npm, the servers, the worker and its browser. On Windows Ctrl+C
  // reaches everything in the console already, and `detached` would open a second one.
  detached: !windows,
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    if (windows || !child.pid) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      // Already gone; the exit handler below ends this process.
    }
  });
}
child.on('exit', (code) => process.exit(code ?? 0));
