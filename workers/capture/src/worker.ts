// The capture worker's loop: claim a capture job, or else an export job, or else a check job,
// keep its lease alive, run it, upload, repeat. It holds no database, no DATA_DIR and no render key; the server hands it a signed render URL and
// a plan.
import type { Browser } from 'playwright-core';
import { captureOutput, CaptureTimeout } from './capture.ts';
import { runChecks } from './checks/index.ts';
import type { CaptureClient, CheckClient, HeldResult } from './client.ts';
import type { ExportClient } from './encode/client.ts';
import { exportOutput } from './encode/index.ts';
import { launchCaptureBrowser } from './harness/browser.ts';
import { CaptureError } from './harness/session.ts';

export interface WorkerLog {
  info(message: string, details?: object): void;
  warn(message: string, details?: object): void;
}

export interface CaptureWorkerOptions {
  client: CaptureClient;
  workerId: string;
  /** The render listener as this worker reaches it; replaces the origin of every claimed URL. */
  renderOrigin: string;
  pollMs: number;
  log: WorkerLog;
  /**
   * Runtime checks: when set, the worker claims a check job whenever no capture job is queued.
   * `measuredOn` names this capture host in every result.
   */
  checks?: { client: CheckClient; measuredOn: string };
  /**
   * GIF and MP4 exports: claimed after captures, before checks, only when ffmpeg was found. `tmpRoot` holds
   * the frames until they are encoded.
   */
  exports?: { client: ExportClient; ffmpeg: string; tmpRoot?: string };
  /** Chromium's own sandbox for the browser the worker launches (harness/browser.ts); off unless set. */
  chromiumSandbox?: boolean;
  /**
   * Called after every turn of the claim loop and every job heartbeat that went through, and after every failed turn,
   * so the container's healthcheck can tell a working worker from one that only retries (src/health.ts).
   */
  onHealth?: (ok: boolean, problem?: string) => void;
  /** Tests inject a shared browser; the worker then never closes it. */
  launch?: (renderOrigin: string) => Promise<Browser>;
}

export type JobOutcome = 'idle' | 'done' | 'failed' | 'released' | 'lost';

export interface CaptureWorker {
  /** Claims and runs at most one job. Throws when the server or the browser is unavailable. */
  runOnce(): Promise<JobOutcome>;
  start(): void;
  stop(): Promise<void>;
}

/** Keeps the path and signature of a claimed URL and points it at this worker's render origin. */
export function onRenderOrigin(renderUrl: string, renderOrigin: string): string {
  const url = new URL(renderUrl);
  return new URL(`${url.pathname}${url.search}`, renderOrigin).href;
}

/**
 * Wait after the server or Chromium failed: 1 s, doubling to 30 s. Short at first because `npm run dev` starts the
 * worker next to the server, which needs a moment to listen; long later so a stopped server does not fill the log.
 */
export function backoffMs(failures: number): number {
  return Math.min(30_000, 1000 * 2 ** Math.max(0, failures - 1));
}

export function createCaptureWorker(options: CaptureWorkerOptions): CaptureWorker {
  const { client, workerId, renderOrigin, log, checks, exports } = options;
  const launch =
    options.launch ??
    ((origin: string) =>
      launchCaptureBrowser(origin, { sandbox: options.chromiumSandbox ?? false }));
  const health = options.onHealth ?? (() => undefined);
  const ownsBrowser = options.launch === undefined;
  let browser: Browser | null = null;
  let running = false;
  let loop: Promise<void> | null = null;
  let wake: (() => void) | null = null;

  async function ensureBrowser(): Promise<Browser> {
    if (browser?.isConnected()) return browser;
    const launched = await launch(renderOrigin);
    browser = launched;
    // Only this browser's own disconnect clears it: a dropped one that goes away late must not clear its successor.
    launched.on('disconnected', () => {
      if (browser === launched) browser = null;
    });
    return launched;
  }

  async function dropBrowser(): Promise<void> {
    const old = browser;
    browser = null;
    if (old && ownsBrowser) await old.close().catch(() => undefined);
  }

  interface Held {
    jobId: string;
    outputId: string;
    renderUrl: string;
    attempts: number;
    heartbeatMs: number;
  }
  interface JobKind<T> {
    name: 'capture' | 'check' | 'export';
    calls: Pick<CaptureClient, 'heartbeat' | 'fail'>;
    work(chromium: Browser, renderUrl: string): Promise<T>;
    complete(result: T): Promise<HeldResult>;
    done(result: T): object;
    /** The work finished but left the browser unusable: drop it once the job is settled, whatever the outcome. */
    browserStuck?(result: T): boolean;
  }

  /** Runs one claimed job: heartbeat while it works, then upload, or report why it could not finish. */
  async function runJob<T>(chromium: Browser, job: Held, kind: JobKind<T>): Promise<JobOutcome> {
    const renderUrl = onRenderOrigin(job.renderUrl, renderOrigin);
    log.info(`${kind.name} started`, {
      jobId: job.jobId,
      outputId: job.outputId,
      attempt: job.attempts,
    });

    // Set from the heartbeat callback; `as` keeps TypeScript from narrowing it to null for good.
    let lost = null as string | null;
    const heartbeat = setInterval(() => {
      kind.calls.heartbeat(job.jobId, workerId).then(
        (r) => {
          if (!r.ok) lost = r.reason;
          // A long export holds the loop for minutes; a heartbeat the server answered shows it still works.
          else health(true);
        },
        (error: unknown) =>
          log.warn('heartbeat failed', { jobId: job.jobId, error: String(error) }),
      );
    }, job.heartbeatMs);

    let dropAfter = false;
    try {
      const result = await kind.work(chromium, renderUrl);
      dropAfter = kind.browserStuck?.(result) ?? false;
      if (lost) {
        log.warn(`lease lost; dropping the ${kind.name}`, { jobId: job.jobId, reason: lost });
        return 'lost';
      }
      const stored = await kind.complete(result);
      if (!stored.ok) {
        log.warn(`the server refused the ${kind.name}`, {
          jobId: job.jobId,
          reason: stored.reason,
        });
        return 'lost';
      }
      log.info(`${kind.name} done`, { jobId: job.jobId, ...kind.done(result) });
      return 'done';
    } catch (error) {
      if (error instanceof CaptureTimeout && error.browserStuck) await dropBrowser();
      if (!(error instanceof CaptureError) && !browser) {
        // Chromium went away under the job: the worker's fault, not the output's.
        await kind.calls.fail(
          job.jobId,
          workerId,
          `Chromium stopped during the ${kind.name}: ${String(error)}`,
          true,
        );
        return 'released';
      }
      const retry = error instanceof CaptureError ? error.retry : true;
      const message = error instanceof Error ? error.message : String(error);
      const result = await kind.calls.fail(job.jobId, workerId, message, retry);
      log.warn(`${kind.name} failed`, {
        jobId: job.jobId,
        retry,
        error: message,
        recorded: result.ok,
      });
      return retry ? 'released' : 'failed';
    } finally {
      clearInterval(heartbeat);
      // After the upload (or the lost lease, or a failed upload): the results are good, the browser is not.
      if (dropAfter) await dropBrowser();
    }
  }

  async function runOnce(): Promise<JobOutcome> {
    // Chromium first: a worker that cannot capture must not claim jobs and burn their attempts.
    const chromium = await ensureBrowser();
    // Captures first: the run board waits for thumbnails, while checks only add badges.
    const capture = await client.claim(workerId);
    if (capture) {
      return runJob(chromium, capture, {
        name: 'capture',
        calls: client,
        work: (c, url) => captureOutput(c, url, capture.plan),
        complete: (result) =>
          client.complete(capture.jobId, {
            workerId,
            files: result.files,
            blockedRequests: result.blockedCount,
          }),
        done: (result) => ({ files: result.files.length, blockedRequests: result.blockedCount }),
      });
    }
    // Exports next: the user asked for this one and waits on the export page.
    const exported = exports ? await exports.client.claim(workerId) : null;
    if (exports && exported) {
      return runJob(chromium, exported, {
        name: 'export',
        calls: exports.client,
        work: (c, url) =>
          exportOutput(c, url, exported.plan, {
            ffmpeg: exports.ffmpeg,
            ...(exports.tmpRoot ? { tmpRoot: exports.tmpRoot } : {}),
          }),
        async complete(result) {
          for (const clip of result.clips) {
            const sent = await exports.client.uploadClip(exported.jobId, {
              workerId,
              kind: clip.kind,
              durationMs: clip.durationMs,
              dataBase64: clip.data.toString('base64'),
            });
            if (!sent.ok) return sent;
          }
          return exports.client.complete(exported.jobId, workerId);
        },
        done: (result) => ({
          clips: result.clips.map((c) => `${c.kind}:${c.data.length}`).join(' '),
          frames: result.frames,
          frameBytes: result.frameBytes,
          blockedRequests: result.blockedCount,
        }),
      });
    }
    if (!checks) return 'idle';
    const check = await checks.client.claim(workerId);
    if (!check) return 'idle';
    return runJob(chromium, check, {
      name: 'check',
      calls: checks.client,
      work: (c, url) => runChecks(c, url, check.plan),
      complete: (result) =>
        checks.client.complete(check.jobId, {
          workerId,
          measuredOn: checks.measuredOn,
          results: result.results,
        }),
      // A stalled input run whose context would not close.
      browserStuck: (result) => result.browserStuck,
      done: (result) => ({
        results: result.results.map((r) => `${r.checkId}:${r.status}`).join(' '),
        ...(result.browserStuck ? { browserStuck: true } : {}),
      }),
    });
  }

  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  async function run(): Promise<void> {
    let lastProblem = '';
    let failures = 0;
    while (running) {
      try {
        const outcome = await runOnce();
        if (failures > 0) log.info('connected again');
        health(true);
        lastProblem = '';
        failures = 0;
        if (outcome === 'idle') await pause(options.pollMs);
      } catch (error) {
        failures += 1;
        const problem = error instanceof Error ? error.message : String(error);
        // Say it once, not on every retry while the server is down.
        if (problem !== lastProblem) log.warn(`retrying: ${problem}`);
        health(false, problem);
        lastProblem = problem;
        await pause(backoffMs(failures));
      }
    }
  }

  return {
    runOnce,
    start() {
      if (running) return;
      running = true;
      loop = run();
    },
    async stop() {
      running = false;
      wake?.();
      await loop;
      await dropBrowser();
    },
  };
}
