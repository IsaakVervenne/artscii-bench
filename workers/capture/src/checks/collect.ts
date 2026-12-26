// The browser side of a check job: open the output behind the harness's guard with the in-page hooks in place,
// follow the plan's timeline in real time, then open it once more in portrait, and once each for `interaction`
// and `media-input` when they are planned, each under a budget of its own (input-budget.ts). Everything the checks need ends up in one Evidence object; the rules
// themselves are in the check folders.
//
// When Chromium says a run's page went away (page-gone.ts: its renderer crashed, or its tab closed without the
// worker asking), that run ends there and the job goes on: the main run keeps what it measured before (`mainGone`
// says what it missed), the portrait still is missing with the reason, an input run's check warns. Any
// other error is the worker's and fails the job, so worker bugs stay visible.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Browser, BrowserContext, CDPSession, Page } from 'playwright-core';
import type { CheckPlan } from '@artscii/shared/checks';
import type { NetworkLog } from '../harness/guard.ts';
import {
  CaptureError,
  openOutput,
  type OpenOptions,
  type OutputSession,
} from '../harness/session.ts';
import {
  clip,
  isMissing,
  type ErrorEvidence,
  type Evidence,
  type GlyphReport,
  type MainRunGone,
  type Missing,
  type Still,
} from './evidence.ts';
import {
  CRASH_SIGNAL_WAIT_MS,
  INPUT_CLOSE_GRACE_MS,
  inputRunBudgetMs,
  JOB_RESERVE_MS,
  skippedAfterStuckReason,
  withInputBudget,
  type InputCheck,
} from './input-budget.ts';
import type { InputRun, InputRunHooks, OpenInputRun, PageGone } from './input-run.ts';
import {
  closeWithin,
  trackPageGone,
  watchPageGone,
  type GoneAt,
  type PageGoneTracker,
} from './page-gone.ts';
import { hostMemorySince, oomKillCount } from './host-memory.ts';
import { collectInteraction } from './interaction/session.ts';
import { collectMedia } from './media-input/session.ts';
import { decodePng } from './pixels.ts';
import {
  errorsReadout,
  fpsReadout,
  glyphReadout,
  MAX_READOUT_CHARS,
  parseReadout,
  type ErrorsReadout,
  type FpsReadout,
} from './readouts.ts';

const pageScript = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const ERROR_LISTENER = pageScript('./no-errors/listener.page.js');
const FPS_COUNTER = pageScript('./fps/counter.page.js');
const GLYPH_HOOKS = pageScript('./glyph-medium/hooks.page.js');

/** Message texts kept per kind; the rest are only counted. */
const KEPT_MESSAGES = 50;

/** Canvases the glyph readout lists; an atlas of thousands of small canvases is still accounted, just not listed. */
const MAX_LEDGERS = 2000;

/**
 * Chromium's own messages about blocked requests and CSP; `no-network` counts those requests, not `no-errors`.
 * Chromium 1.64 writes "Connecting to '…' violates the following Content Security Policy directive" and adds
 * "Fetch API cannot load … Refused to connect …" for a fetch; older ones wrote "Refused to connect to '…'".
 */
const BROWSER_NETWORK_MESSAGE = /^(?:Failed to load resource|Refused to )|Content Security Policy/;
/**
 * A CSP refusal of one URL, one line per request (the extra "Fetch API cannot load" line does not match, so a
 * fetch counts once). Behind the render origin's CSP such a request never reaches the guard, so `no-network`
 * counts these too. Refusals without a URL (eval) are not requests.
 */
const CSP_URL_REFUSAL =
  /'(?:https?|wss?|ftp):\/\/[^']*'.*(?:violates the following Content Security Policy|because it violates)/;

export interface ReadoutNames {
  errors: string;
  fps: string;
  glyph: string;
}

/** Random global names for the readouts, so two scripts or a piece's own globals never collide with them. */
export function readoutNames(): ReadoutNames {
  const name = () => `__artscii_${randomBytes(12).toString('hex')}`;
  return { errors: name(), fps: name(), glyph: name() };
}

/**
 * The one init script of a check job: the three page scripts inside a closure, so none of their functions
 * becomes a global the piece could call, each started on its own so one that fails leaves the others running.
 */
export function initScript(names: ReadoutNames, plan: CheckPlan): string {
  const s = JSON.stringify;
  return [
    '(() => {',
    ERROR_LISTENER,
    FPS_COUNTER,
    GLYPH_HOOKS,
    `try { artsciiErrorListener(${s(names.errors)}); } catch (e) {}`,
    `try { artsciiFpsCounter(${s(names.fps)}); } catch (e) {}`,
    `try { artsciiGlyphHooks(${s(names.glyph)}, ${plan.glyphWindowMs}, ${MAX_LEDGERS}); } catch (e) {}`,
    '})();',
  ].join('\n');
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(at: number): Promise<void> {
  while (performance.now() < at) await sleep(Math.max(1, at - performance.now()));
}

/**
 * Calls a readout in the page's main world and returns it checked by `validate` (readouts.ts). The piece can
 * shape what the readout returns, so only a string of bounded length leaves the page: `window` (unlike
 * `globalThis`) cannot be shadowed, the readout's property cannot be replaced, and `typeof` and a string's
 * `length` cannot be hooked. A longer string comes back as its length only.
 */
// The page's global, for the function page.evaluate runs there; the worker itself has no DOM types.
declare const window: Record<string, unknown>;

async function readout<T>(page: Page, name: string, validate: (value: unknown) => T): Promise<T> {
  const json = await page.evaluate(
    ([n, max]) => {
      const fn = window[n];
      if (typeof fn !== 'function') return null;
      const s: unknown = (fn as () => unknown)();
      if (typeof s !== 'string') return null;
      return s.length > max ? s.length : s;
    },
    [name, MAX_READOUT_CHARS] as const,
  );
  return validate(parseReadout(json));
}

// The page can throw from inside a readout, so the reason is page text: clipped like every other.
const missing = (why: unknown): Missing => ({
  missing: clip(why instanceof Error ? why.message : String(why)),
});

async function heapUsed(cdp: CDPSession): Promise<number> {
  await cdp.send('HeapProfiler.collectGarbage');
  const { usedSize } = await cdp.send('Runtime.getHeapUsage');
  return usedSize;
}

export interface CollectOptions {
  /** Called with each context as soon as it exists, so a deadline can close it. */
  onContext?: (context: BrowserContext) => void;
  /**
   * The job's deadline as a `performance.now()` time. An input run's budget ends JOB_RESERVE_MS before it, so a
   * stalled input run never takes the other checks' results down with the job.
   */
  deadlineAt?: number;
  /**
   * Called when closing a run hung (a stalled input run, or a page that went away): the browser should be thrown away
   * after the job.
   */
  onBrowserStuck?: () => void;
}

export async function collectEvidence(
  browser: Browser,
  renderUrl: string,
  plan: CheckPlan,
  options: CollectOptions = {},
): Promise<Evidence> {
  const names = readoutNames();
  // A piece can throw or log in a tight loop: keep every time (to count) but only the first texts.
  const reported: { message: string | null; t: number }[] = [];
  const consoles: { text: string | null; t: number }[] = [];
  const cspRefusals: string[] = [];
  let cspRefusalCount = 0;
  const keep = (list: unknown[], text: string) => (list.length < KEPT_MESSAGES ? clip(text) : null);
  const noteRefusal = (text: string) => {
    cspRefusalCount += 1;
    if (cspRefusals.length < KEPT_MESSAGES) cspRefusals.push(clip(text));
  };
  let framesAttached = 0;
  const main = trackPageGone(CRASH_SIGNAL_WAIT_MS);
  // The host's OOM kills so far, so a crash can say whether the kernel killed something during the run.
  const oomKillsBefore = oomKillCount();
  // The guard's log from `prepare`, so the main run's requests still count when its page crashes before the load
  // event and openOutput throws. Later runs add theirs to it.
  let blocked: NetworkLog = { blocked: [], blockedCount: 0 };
  // Where the error times count from when the page never loaded.
  let navigatedAt = performance.now();

  // Once closing a run hung, the next one would open in a browser that is being thrown away.
  let stuck = false;
  const noteStuck = () => {
    stuck = true;
    options.onBrowserStuck?.();
  };

  // A page the render listener would not serve stays the job's failure, as before (a CaptureError); any other error
  // is the worker's unless Chromium says the page went away while it loaded.
  const opened = await openWatched(browser, main, renderUrl, {
    viewport: plan.viewport,
    timeoutMs: 0,
    ...(options.onContext ? { onContext: options.onContext } : {}),
    prepare: async (context, network) => {
      blocked = network;
      await context.addInitScript({ content: initScript(names, plan) });
      context.on('weberror', (e) => {
        reported.push({ message: keep(reported, e.error().message), t: performance.now() });
      });
      context.on('console', (m) => {
        if (m.type() !== 'error') return;
        const text = m.text();
        const kind = cspRefusalOf(text);
        if (kind === 'refused') {
          noteRefusal(text);
        } else if (kind === 'piece') {
          consoles.push({ text: keep(consoles, text), t: performance.now() });
        }
      });
      context.on('page', (p) => {
        p.on('frameattached', () => {
          framesAttached += 1;
        });
      });
      navigatedAt = performance.now();
    },
  });
  const session = 'session' in opened ? opened.session : null;
  if ('stuck' in opened && opened.stuck) noteStuck();

  const pngs: { plannedMs: number; atMs: number; png: Buffer }[] = [];
  let glyph: GlyphReport | Missing = { missing: 'not read' };
  let inPage: ErrorsReadout | Missing = { missing: 'not read' };
  let fpsStart: FpsReadout | Missing = { missing: 'not read' };
  let fps: Evidence['fps'] = { missing: 'not read' };
  let fpsStartedAt = 0;
  let memoryStart: { bytes: number; atMs: number } | Missing = { missing: 'not read' };
  let memory: Evidence['memory'] = { missing: 'not read' };
  // When each readout of the timeline returned, as `performance.now()`.
  const doneAt = new Map<TimelineStep, number>();
  const loadedAt = session?.loadedAt ?? null;

  if (session) {
    const { page, context, close } = session;
    const at = session.loadedAt;
    main.watch.loaded(page);
    try {
      const sinceLoad = () => Math.floor(performance.now() - at);
      type Action = { at: number; order: number; step?: TimelineStep; run: () => Promise<void> };
      const timeline = async (): Promise<void> => {
        const cdp = await context.newCDPSession(page);
        const actions: Action[] = [
          ...plan.stillTimesMs.map((plannedMs): Action => ({
            at: plannedMs,
            order: 0,
            run: async () => {
              const atMs = sinceLoad();
              pngs.push({ plannedMs, atMs, png: await page.screenshot({ type: 'png' }) });
            },
          })),
          {
            at: plan.memoryStartMs,
            order: 1,
            step: 'memoryStart',
            run: async () => {
              memoryStart = await heapUsed(cdp).then(
                (bytes) => ({ bytes, atMs: sinceLoad() }),
                missing,
              );
            },
          },
          {
            // Just after the hooks stopped recording, so the counts cover the whole window.
            at: plan.glyphWindowMs + 100,
            order: 2,
            step: 'glyph',
            run: async () => {
              glyph = await readout(page, names.glyph, glyphReadout).catch(missing);
            },
          },
          {
            at: plan.errorWindowMs,
            order: 3,
            step: 'errors',
            run: async () => {
              inPage = await readout(page, names.errors, errorsReadout).catch(missing);
            },
          },
          {
            at: plan.fpsStartMs,
            order: 4,
            step: 'fpsStart',
            run: async () => {
              fpsStart = await readout(page, names.fps, fpsReadout).catch(missing);
              fpsStartedAt = performance.now();
            },
          },
          {
            at: plan.fpsStartMs + plan.fpsWindowMs,
            order: 5,
            step: 'fps',
            run: async () => {
              // A busy page can make the start readout late; the window still gets its full length.
              await until(fpsStartedAt + plan.fpsWindowMs);
              const start = fpsStart;
              const startAtMs = Math.round(fpsStartedAt - at);
              fps = await readout(page, names.fps, fpsReadout).then((end) => {
                if ('missing' in start) return start;
                return { frames: end.frames - start.frames, ms: end.now - start.now, startAtMs };
              }, missing);
            },
          },
          {
            at: plan.memoryEndMs,
            order: 6,
            step: 'memory',
            run: async () => {
              const start = memoryStart;
              memory = await heapUsed(cdp).then(
                (bytes) =>
                  'missing' in start
                    ? start
                    : {
                        startBytes: start.bytes,
                        endBytes: bytes,
                        startAtMs: start.atMs,
                        endAtMs: sinceLoad(),
                      },
                missing,
              );
            },
          },
        ];
        actions.sort((a, b) => a.at - b.at || a.order - b.order);
        for (const action of actions) {
          await until(at + action.at);
          // The page went away: nothing more to measure on it.
          if (main.gone()) return;
          await action.run();
          if (action.step) doneAt.set(action.step, performance.now());
        }
      };
      // A crashed page's calls throw or never return, so the timeline races Chromium's signal. Once the signal won,
      // the timeline stops at its next step, and the close below makes what it waits on fail.
      const ran = await Promise.race([
        timeline().then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ error }),
        ),
        main.signal,
      ]);
      if ('error' in ran) await main.explain(ran.error);
    } finally {
      main.watch.closing();
      // A page that went away is closed within a grace, as an input run is; a hung close drops the browser.
      if (main.gone()) {
        if (await closeWithin(close, INPUT_CLOSE_GRACE_MS)) noteStuck();
      } else {
        await close();
      }
    }
  }
  // Set once the signal came, and in time to explain a failed load; the page also counts as gone when it crashed
  // under the timeline's last calls, which turned the crash into missing readouts.
  const gone = main.gone();
  // A browser that went away closes every page, which looks like a page closing itself: that is the worker's problem.
  if (gone && !browser.isConnected()) throw new Error('Chromium stopped during the main run');

  let mainGone: MainRunGone | null = null;
  if (gone) {
    const atMs = loadedAt === null ? null : Math.max(0, Math.round(gone.at - loadedAt));
    const reason = goneText(gone.how, atMs, 'main');
    const cut: Missing = { missing: `${reason}, before this was measured` };
    // A readout that came back missing around the crash missed it because of the crash.
    const cutShort = <T extends object>(step: TimelineStep, value: T | Missing): T | Missing => {
      const t = doneAt.get(step);
      return isMissing(value) && (t === undefined || t > gone.at - CRASH_SIGNAL_WAIT_MS)
        ? cut
        : value;
    };
    glyph = cutShort('glyph', glyph);
    inPage = cutShort('errors', inPage);
    fps = cutShort('fps', fps);
    memory = cutShort('memory', memory);
    mainGone = {
      how: gone.how,
      atMs,
      reason,
      stillsMissed: Math.max(0, plan.stillTimesMs.length - pngs.length),
      errorWindowCut: !doneAt.has('errors'),
      host: hostMemorySince(oomKillsBefore),
    };
  }
  const taken = [...pngs];

  const errorsFrom = loadedAt ?? navigatedAt;
  const windowEnd = errorsFrom + plan.errorWindowMs;
  const errors: ErrorEvidence = {
    reported: reported
      .filter((r) => r.t <= windowEnd && r.message !== null)
      .map((r) => ({ message: r.message!, atMs: Math.round(r.t - errorsFrom) })),
    reportedCount: reported.filter((r) => r.t <= windowEnd).length,
    inPage,
    consoleErrors: consoles.filter((c) => c.t <= windowEnd && c.text !== null).map((c) => c.text!),
    consoleErrorCount: consoles.filter((c) => c.t <= windowEnd).length,
  };
  // In-flight readouts may still settle after this: the evidence is what was there by now.
  const read = { glyph, fps, memory, inPage };

  // A main run whose close hung leaves a browser that is being thrown away: the portrait run would only wait in it
  // until the job's deadline, as an input run would (skippedAfterStuckReason).
  const portraitRun = stuck
    ? {
        still: {
          missing:
            'the portrait run was skipped: closing the main run hung, so the browser is being replaced',
        },
        stuck: false,
      }
    : await portraitStill(browser, renderUrl, plan, options, blocked);
  if (portraitRun.stuck) noteStuck();
  const budgeted = async <T extends object>(
    check: InputCheck,
    collect: (open: OpenInputRun) => Promise<T | Missing>,
  ): Promise<T | Missing> => {
    if (stuck) return { missing: skippedAfterStuckReason(check) };
    const own = inputRunBudgetMs(check, plan);
    const left =
      options.deadlineAt === undefined
        ? Infinity
        : Math.floor(options.deadlineAt - JOB_RESERVE_MS - performance.now());
    const out = await withInputBudget({
      check,
      budgetMs: Math.min(own, left),
      jobLimited: left < own,
      open: (hooks) =>
        openInputRun(browser, renderUrl, plan, {
          hooks: {
            ...hooks,
            onContext: (c) => {
              options.onContext?.(c);
              hooks.onContext(c);
            },
          },
          network: blocked,
          onRefusal: noteRefusal,
        }),
      collect,
    });
    if (out.browserStuck) noteStuck();
    return out.evidence;
  };
  const notPlanned: Missing = { missing: 'not planned' };
  const interaction = plan.skip.includes('interaction')
    ? notPlanned
    : await budgeted('interaction', (open) => collectInteraction(open, plan));
  const media = plan.skip.includes('media-input')
    ? notPlanned
    : await budgeted('media-input', (open) => collectMedia(open, plan));
  const stills: Still[] = taken.map((p) => ({
    plannedMs: p.plannedMs,
    atMs: p.atMs,
    image: decodePng(p.png),
  }));
  return {
    plan,
    stills,
    mainGone,
    portrait: portraitRun.still,
    network: {
      blocked: blocked.blocked,
      blockedCount: blocked.blockedCount,
      refused: refusedRequests(cspRefusals, cspRefusalCount, read.inPage),
    },
    errors,
    fps: read.fps,
    glyph: read.glyph,
    framesAttached,
    memory: read.memory,
    interaction,
    media,
  };
}

type Opened = { session: OutputSession } | { gone: GoneAt; stuck: boolean };

/**
 * Opens a run's page (the main or portrait run) while it watches for Chromium's signal (page-gone.ts): the
 * session, or the signal when the page went away before its load event. A crashed page's navigation may fail, or may
 * never settle, so the open races the signal, and the context is closed within the grace once the signal won (a hung
 * close says to drop the browser). A CaptureError, and any other error without the signal, is rethrown.
 */
async function openWatched(
  browser: Browser,
  gone: PageGoneTracker,
  renderUrl: string,
  options: OpenOptions,
): Promise<Opened> {
  // Set from `prepare`; `as` keeps TypeScript from narrowing it to null for good.
  let context = null as BrowserContext | null;
  const opening = openOutput(browser, renderUrl, {
    ...options,
    prepare: async (c, network) => {
      context = c;
      gone.watch.prepare(c);
      await options.prepare?.(c, network);
    },
  });
  const first = await Promise.race([
    opening.then(
      (session) => ({ session }),
      (error: unknown) => ({ error }),
    ),
    gone.signal,
  ]);
  if ('session' in first) return first;
  if ('error' in first && first.error instanceof CaptureError) throw first.error;
  const signal = 'error' in first ? await gone.explain(first.error) : first;
  // A load that settles after the signal is closed at once.
  void opening.then(
    (session) => session.close(),
    () => undefined,
  );
  const opened = context;
  const stuck = opened ? await closeWithin(() => opened.close(), INPUT_CLOSE_GRACE_MS) : false;
  return { gone: signal, stuck };
}

/** The main run's readouts, so a crash can tell which of them it cut short. */
type TimelineStep = 'memoryStart' | 'glyph' | 'errors' | 'fpsStart' | 'fps' | 'memory';

/** Names how and when a run's page went away, for the details of the checks it cut short. */
export function goneText(how: PageGone, atMs: number | null, run: 'main' | 'portrait'): string {
  const what = how === 'crashed' ? 'the page crashed' : "the page's tab closed";
  const when =
    atMs === null ? 'before its load event' : `${(atMs / 1000).toFixed(1)} s after its load event`;
  return `${what} ${when} in the ${run} run`;
}

/** Adds a later run's blocked requests to the job's, as the portrait run does. */
function mergeBlocked(into: NetworkLog, from: NetworkLog): void {
  into.blockedCount += from.blockedCount;
  for (const b of from.blocked) {
    if (into.blocked.length < 200) into.blocked.push(b);
  }
}

/**
 * One more run of the piece for an input check, at the main viewport, with the same init script as the main run
 * (fresh readout names; nothing reads them), so the piece runs with the same hooks and its stills compare with
 * the idle run's. Its requests count for `no-network`: those the guard stopped and those the CSP refused, since
 * a click can make a piece reach out where the idle run did not.
 *
 * Chromium's word that the page went away goes to `hooks.onGone` (page-gone.ts): a renderer crash from the
 * moment the page exists, a close once it has loaded and only when the worker did not close it. A close because the
 * whole browser went away is told apart by input-budget.ts; one because the job's deadline closed every context, by
 * runChecks.
 */
async function openInputRun(
  browser: Browser,
  renderUrl: string,
  plan: CheckPlan,
  options: {
    hooks: InputRunHooks;
    network: NetworkLog;
    onRefusal: (text: string) => void;
  },
): Promise<InputRun> {
  const { hooks, network, onRefusal } = options;
  let exceptions = 0;
  const watch = watchPageGone((how) => hooks.onGone(how));
  const session = await openOutput(browser, renderUrl, {
    viewport: plan.viewport,
    timeoutMs: 0,
    onContext: hooks.onContext,
    prepare: async (context) => {
      watch.prepare(context);
      await context.addInitScript({ content: initScript(readoutNames(), plan) });
      context.on('weberror', () => {
        exceptions += 1;
      });
      context.on('console', (m) => {
        if (m.type() === 'error' && cspRefusalOf(m.text()) === 'refused') onRefusal(m.text());
      });
    },
  });
  watch.loaded(session.page);
  let merged = false;
  return {
    page: session.page,
    context: session.context,
    loadedAt: session.loadedAt,
    exceptions: () => exceptions,
    inputSent: () => hooks.onInput(),
    close: async () => {
      watch.closing();
      if (!merged) {
        merged = true;
        mergeBlocked(network, session.network);
      }
      await session.close();
    },
  };
}

/**
 * The second viewport for `responsive`, in a fresh context behind the same guard; its requests count too. A page that
 * Chromium reports gone (page-gone.ts) leaves the still missing with a reason naming it; any other error is the
 * worker's, as in the main run.
 */
async function portraitStill(
  browser: Browser,
  renderUrl: string,
  plan: CheckPlan,
  options: CollectOptions,
  network: NetworkLog,
): Promise<{ still: Still | Missing; stuck: boolean }> {
  const gone = trackPageGone(CRASH_SIGNAL_WAIT_MS);
  // Set from `prepare`; `as` keeps TypeScript from narrowing it to null for good.
  let log = null as NetworkLog | null;
  let opened: Opened;
  try {
    opened = await openWatched(browser, gone, renderUrl, {
      viewport: plan.portraitViewport,
      timeoutMs: 0,
      ...(options.onContext ? { onContext: options.onContext } : {}),
      prepare: async (_context, n) => {
        log = n;
      },
    });
  } catch (error) {
    if (error instanceof CaptureError) return { still: missing(error), stuck: false };
    throw error;
  }
  if (!('session' in opened)) {
    if (!browser.isConnected()) throw new Error('Chromium stopped during the portrait run');
    if (log) mergeBlocked(network, log);
    return {
      still: { missing: `${goneText(opened.gone.how, null, 'portrait')}, so it has no still` },
      stuck: opened.stuck,
    };
  }
  const session = opened.session;
  const { page, loadedAt } = session;
  gone.watch.loaded(page);
  try {
    const shot = async () => {
      await until(loadedAt + plan.portraitAtMs);
      const atMs = Math.floor(performance.now() - loadedAt);
      return { atMs, png: await page.screenshot({ type: 'png' }) };
    };
    const first = await Promise.race([
      shot().then(
        (taken) => ({ taken }),
        (error: unknown) => ({ error }),
      ),
      gone.signal,
    ]);
    if ('taken' in first) {
      mergeBlocked(network, session.network);
      const { atMs, png } = first.taken;
      return { still: { plannedMs: plan.portraitAtMs, atMs, image: decodePng(png) }, stuck: false };
    }
    const g = 'error' in first ? await gone.explain(first.error) : first;
    gone.watch.closing();
    const stuck = await closeWithin(() => session.close(), INPUT_CLOSE_GRACE_MS);
    if (!browser.isConnected()) throw new Error('Chromium stopped during the portrait run');
    mergeBlocked(network, session.network);
    const atMs = Math.max(0, Math.round(g.at - loadedAt));
    return { still: { missing: `${goneText(g.how, atMs, 'portrait')}, before its still` }, stuck };
  } finally {
    gone.watch.closing();
    await session.close();
  }
}

/** Sorts a console error: a CSP refusal of a URL, another message of the browser's own, or the piece's. */
export function cspRefusalOf(text: string): 'refused' | 'browser' | 'piece' {
  if (CSP_URL_REFUSAL.test(text)) return 'refused';
  return BROWSER_NETWORK_MESSAGE.test(text) ? 'browser' : 'piece';
}

/**
 * Requests the CSP refused before they reached the guard. The console (in Node, out of the page's reach) and the
 * in-page listener (which also sees what the console line is not written for) can each miss some; the larger
 * count wins.
 */
export function refusedRequests(
  consoleLines: readonly string[],
  consoleCount: number,
  inPage: { refused: number; refusedUrls: string[] } | Missing,
): Evidence['network']['refused'] {
  const listened = 'missing' in inPage ? 0 : inPage.refused;
  const fromConsole = consoleCount >= listened;
  return {
    count: Math.max(consoleCount, listened),
    examples: fromConsole
      ? consoleLines.slice(0, 10)
      : 'missing' in inPage
        ? []
        : inPage.refusedUrls.slice(0, 10),
  };
}
