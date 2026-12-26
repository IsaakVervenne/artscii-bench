// The in-page readouts come back from code that runs next to the piece, so the piece can shape them: it can
// define `toJSON` on a prototype, which `JSON.stringify` in the readout then calls, or shadow `globalThis`. What
// arrives in Node is therefore untrusted: it is capped in length before it is parsed, and checked field by field
// before a rule reads it. A readout that fails either becomes `missing`, so its check warns.
import type { GlyphCanvas, GlyphReport } from './evidence.ts';

/**
 * The longest readout accepted, in UTF-16 code units. The glyph readout lists at most 2000 canvases of a few
 * hundred characters each; anything near this is a piece answering for the hooks.
 */
export const MAX_READOUT_CHARS = 2_000_000;

/** At most this many strings are kept from a readout's lists, each clipped later. */
const MAX_LIST = 2000;

class BadReadout extends Error {}

function fail(what: string): never {
  throw new BadReadout(`the readout is malformed (${what}); the piece may have tampered with it`);
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    fail(`${what} is no object`);
  return value as Record<string, unknown>;
}

/** A finite number that is not negative: counts, areas and times. */
function amount(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    fail(`${what} is no finite number >= 0`);
  }
  return value;
}

function strings(value: unknown, what: string): string[] {
  if (!Array.isArray(value) || value.length > MAX_LIST) fail(`${what} is no list`);
  return value.map((s, i) => {
    if (typeof s !== 'string') fail(`${what}[${i}] is no string`);
    return s;
  });
}

/** Parses a readout's JSON string after checking its length. */
export function parseReadout(json: unknown): unknown {
  if (typeof json === 'number') {
    fail(`it is ${json} characters, over the limit of ${MAX_READOUT_CHARS}`);
  }
  if (typeof json !== 'string')
    throw new Error('the readout is missing; the init script did not run');
  if (json.length > MAX_READOUT_CHARS) fail(`it is over ${MAX_READOUT_CHARS} characters`);
  return JSON.parse(json) as unknown;
}

export interface FpsReadout {
  frames: number;
  now: number;
}

export function fpsReadout(value: unknown): FpsReadout {
  const r = record(value, 'fps');
  return { frames: amount(r.frames, 'frames'), now: amount(r.now, 'now') };
}

export interface ErrorsReadout {
  exceptions: number;
  rejections: number;
  messages: string[];
  refused: number;
  refusedUrls: string[];
}

export function errorsReadout(value: unknown): ErrorsReadout {
  const r = record(value, 'errors');
  return {
    exceptions: amount(r.exceptions, 'exceptions'),
    rejections: amount(r.rejections, 'rejections'),
    messages: strings(r.messages, 'messages'),
    refused: amount(r.refused, 'refused'),
    refusedUrls: strings(r.refusedUrls, 'refusedUrls'),
  };
}

export function glyphReadout(value: unknown): GlyphReport {
  const r = record(value, 'glyph');
  if (!Array.isArray(r.canvases) || r.canvases.length > MAX_LIST) fail('canvases is no list');
  const canvases = r.canvases.map((c: unknown, i): GlyphCanvas => {
    const o = record(c, `canvases[${i}]`);
    const contextType = o.contextType;
    if (contextType !== null && typeof contextType !== 'string') {
      fail(`canvases[${i}].contextType is no string`);
    }
    return {
      displayArea: amount(o.displayArea, 'displayArea'),
      text: amount(o.text, 'text'),
      shape: amount(o.shape, 'shape'),
      effect: amount(o.effect, 'effect'),
      image: amount(o.image, 'image'),
      background: amount(o.background, 'background'),
      contextType,
      unverified: strings(o.unverified, `canvases[${i}].unverified`),
    };
  });
  const dom = record(r.dom, 'dom');
  const unverified = record(r.unverified, 'unverified');
  const kinds = Object.keys(unverified);
  if (kinds.length > MAX_LIST) fail('unverified has too many kinds');
  return {
    canvases,
    dom: {
      text: amount(dom.text, 'dom.text'),
      shape: amount(dom.shape, 'dom.shape'),
      image: amount(dom.image, 'dom.image'),
    },
    unverified: Object.fromEntries(kinds.map((k) => [k, amount(unverified[k], k)])),
    ops: amount(r.ops, 'ops'),
  };
}
