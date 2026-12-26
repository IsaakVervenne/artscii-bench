// Capture worker entry point: `npm run dev` starts it next to the server. It claims
// capture jobs, and check jobs when no capture is queued, from the API and needs Playwright's Chromium on this
// machine. Modules: src/harness (browser, network guard, page session), src/stills (real-time frames, thumbnail,
// contact sheet), src/checks (the runtime checks), src/input and src/encode (GIF and MP4 exports with
// ffmpeg).
import { createCaptureClient, createCheckClient } from './client.ts';
import { loadWorkerConfig } from './config.ts';
import { createExportClient } from './encode/client.ts';
import { FFMPEG_MISSING_HINT, findFfmpeg } from './encode/ffmpeg.ts';
import { sweepExportDirs } from './encode/index.ts';
import { writeHealth } from './health.ts';
import { createCaptureWorker } from './worker.ts';

const config = loadWorkerConfig();
const stamp = () => new Date().toISOString();
const line = (details?: object) => (details ? ` ${JSON.stringify(details)}` : '');
// Without ffmpeg the worker leaves export jobs for one that has it, instead of failing them.
const ffmpeg = findFfmpeg();
if (!ffmpeg) console.warn(`${stamp()} capture: ${FFMPEG_MISSING_HINT}`);

// The container's healthcheck reads this file (src/health.ts). A write that fails must not stop the worker; it
// only makes the container report unhealthy, so say it once.
let healthWriteFailed = false;
function reportHealth(ok: boolean, problem?: string): void {
  try {
    writeHealth(config.healthFile, {
      at: new Date().toISOString(),
      ok,
      ...(problem === undefined ? {} : { problem: problem.slice(0, 300) }),
    });
    healthWriteFailed = false;
  } catch (error) {
    if (!healthWriteFailed) {
      console.warn(`${stamp()} capture: cannot write ${config.healthFile}: ${String(error)}`);
    }
    healthWriteFailed = true;
  }
}

const worker = createCaptureWorker({
  client: createCaptureClient(config.serverUrl, fetch, config.token),
  checks: {
    client: createCheckClient(config.serverUrl, fetch, config.token),
    measuredOn: config.measuredOn,
  },
  ...(ffmpeg
    ? {
        exports: {
          client: createExportClient(config.serverUrl, fetch, config.token),
          ffmpeg: ffmpeg.path,
          tmpRoot: config.tmpDir,
        },
      }
    : {}),
  workerId: config.workerId,
  renderOrigin: config.renderOrigin,
  chromiumSandbox: config.chromiumSandbox,
  onHealth: reportHealth,
  pollMs: config.pollMs,
  log: {
    info: (message, details) => console.log(`${stamp()} capture: ${message}${line(details)}`),
    warn: (message, details) => console.warn(`${stamp()} capture: ${message}${line(details)}`),
  },
});

console.log(
  `${stamp()} capture: worker ${config.workerId} claims from ${config.serverUrl}, renders from ${config.renderOrigin}, checks measured on ${config.measuredOn}, Chromium sandbox ${config.chromiumSandbox ? 'on' : 'off'}, ffmpeg ${ffmpeg ? `from ${ffmpeg.source}` : 'missing'}`,
);
// Frames a killed worker left behind would otherwise stay on disk for good.
const swept = await sweepExportDirs(config.tmpDir);
if (swept > 0) {
  console.log(`${stamp()} capture: removed ${swept} export folder(s) left by a stopped worker`);
}
worker.start();

async function shutdown(): Promise<void> {
  await worker.stop();
  process.exit(0);
}
process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());
