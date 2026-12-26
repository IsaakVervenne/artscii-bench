// What one check job measures in the browser (checks/collect.ts) and every check reads. Each check is a pure
// function of this, so its rule is tested without a browser and its fixtures through one.
import {
  checkDefinition,
  type CheckId,
  type CheckPlan,
  type CheckResultUpload,
  type CheckStatus,
} from '@artscii/shared/checks';
import type { BlockedRequest } from '../harness/guard.ts';
import type { Point } from '../input/pointer.ts';
import type { SampleKind } from '../input/samples.ts';
import type { HostMemory } from './host-memory.ts';
import type { PageGone } from './input-run.ts';
import type { RgbImage } from './pixels.ts';

export interface Still {
  plannedMs: number;
  /** When the screenshot was taken, in ms after the load event. */
  atMs: number;
  image: RgbImage;
}

/** A measurement that could not be taken; its check reports a warn with the reason instead of a guess. */
export interface Missing {
  missing: string;
}

export function isMissing<T extends object>(value: T | Missing): value is Missing {
  return 'missing' in value;
}

export interface ErrorEvidence {
  /** Uncaught exceptions and unhandled rejections Chromium reported, in the error window. */
  reported: { message: string; atMs: number }[];
  reportedCount: number;
  /**
   * Trusted `error` and `unhandledrejection` events the in-page listener saw before any of the piece's own
   * handlers. Higher than `reportedCount` when the piece cancels the event to hide it from the console.
   */
  inPage: { exceptions: number; rejections: number; messages: string[] } | Missing;
  /** console.error calls in the error window, without Chromium's own network and CSP messages. */
  consoleErrors: string[];
  consoleErrorCount: number;
}

/** One visible canvas, as the glyph hooks account for it (glyph-medium/hooks.page.js). */
export interface GlyphCanvas {
  /** CSS px² of the canvas inside the viewport. */
  displayArea: number;
  /** Estimated drawn area per kind, in canvas px², summed over the hook window. */
  text: number;
  shape: number;
  effect: number;
  image: number;
  background: number;
  contextType: string | null;
  /** Drawing reached it where the hooks cannot see (WebGL, a worker, an unknown bitmap). */
  unverified: string[];
}

export interface GlyphReport {
  canvases: GlyphCanvas[];
  /** CSS px² inside the viewport. */
  dom: { text: number; shape: number; image: number };
  /** Counts of paths the hooks cannot follow, by kind. */
  unverified: Record<string, number>;
  ops: number;
}

/** One window of the input run: the share of pixels that changed between the still at its start and at its end. */
export interface InteractionWindow {
  kind: 'rest' | 'input';
  /** Screenshot times, in ms after the load event. */
  fromMs: number;
  toMs: number;
  changed: number;
}

/**
 * The run with pointer input (interaction/session.ts): rest and input windows as they were taken, rest, input,
 * rest, input, ..., rest, with a settle time before every rest window but the first.
 */
export interface InteractionEvidence {
  windows: InteractionWindow[];
  /** One per input window, in order. */
  segments: { moves: number; clicked: Point | null }[];
  /** Exceptions Chromium reported during the run, for the details. */
  exceptions: number;
}

/** One sample fed through the file input, and the stills after it. */
export interface MediaAttempt {
  sample: SampleKind;
  /** ms after the load event. */
  feedAtMs: number;
  stills: Still[];
  /** Why the sample could not be set, as page-independent text. */
  error?: string;
}

/** The run that feeds a sample (media-input/session.ts). */
export interface MediaEvidence {
  /** The still before any file was fed. */
  before: Still;
  /** `<input type="file">` elements in the document when the sample was due. */
  fileInputs: number;
  /** The first input's `accept`, clipped. */
  accept: string | null;
  attempts: MediaAttempt[];
  exceptions: number;
}

/**
 * Chromium reported the main run's page gone before the run's timeline ended: its renderer crashed, or its tab
 * closed without the worker asking. What was measured before it stays; what was not is missing with `reason`.
 */
export interface MainRunGone {
  how: PageGone;
  /** ms after the load event; null when the page went before its load event. */
  atMs: number | null;
  /** Names the crash and when, for the details. */
  reason: string;
  /** Planned stills that were not taken. */
  stillsMissed: number;
  /** The error window had not ended, so the page's later errors were never seen. */
  errorWindowCut: boolean;
  /** The capture host's memory at the crash, so a crash the host caused can be told from the piece's own. */
  host: HostMemory;
}

export interface Evidence {
  plan: CheckPlan;
  /** The main run's stills, as many as were taken (fewer than planned only when `mainGone` says so). */
  stills: Still[];
  mainGone: MainRunGone | null;
  portrait: Still | Missing;
  network: {
    blocked: BlockedRequest[];
    blockedCount: number;
    /** Requests the render origin's CSP refused in the page, so the guard never saw them. */
    refused: { count: number; examples: string[] };
  };
  errors: ErrorEvidence;
  /** Frames counted in the page over `ms` of its clock, from `startAtMs` after the load event. */
  fps: { frames: number; ms: number; startAtMs: number } | Missing;
  glyph: GlyphReport | Missing;
  /** Child frames the page attached at any time; their drawing is outside the main frame's hooks. */
  framesAttached: number;
  memory: { startBytes: number; endBytes: number; startAtMs: number; endAtMs: number } | Missing;
  /** Only measured when `interaction` is planned. */
  interaction: InteractionEvidence | Missing;
  /** Only measured when `media-input` is planned. */
  media: MediaEvidence | Missing;
}

/**
 * Why the main run's stills stop short of the plan: the reason naming the crash, or null when every planned
 * still was taken (also when the page went away later, during the fps or memory window).
 */
export function stillsCutShort(e: Evidence): string | null {
  return e.mainGone && e.mainGone.stillsMissed > 0 ? e.mainGone.reason : null;
}

/** A runtime check: its rule over the evidence. Never throws; a gap becomes a warn. */
export type RuntimeCheck = (evidence: Evidence) => CheckResultUpload;

export function outcome(
  id: CheckId,
  status: CheckStatus,
  value: number | null,
  details: Record<string, unknown>,
): CheckResultUpload {
  const def = checkDefinition(id);
  if (!def) throw new Error(`unknown check ${id}`);
  return { checkId: id, checkerVersion: def.version, status, value, details };
}

/** Rounds for storage: values are read by people, not compared to the last digit. */
export function round(value: number, digits = 4): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

/** Page-controlled text for the details: one line, capped, so a piece cannot fill the database. */
export function clip(text: string, max = 300): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}
