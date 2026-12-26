// Every runtime rule over synthetic Evidence: thresholds, edge cases and the missing measurements that must make a
// check warn instead of guessing. The browser side is in checks.browser.test.ts.
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CHECK_PLAN,
  FPS_WARN_BELOW,
  INTERACTION_FIRST_MS,
  INTERACTION_SETTLES_MS,
  INTERACTION_TRIALS,
  INTERACTION_WINDOW_MS,
  MEMORY_WARN_ABOVE_MB,
  RUNTIME_CHECK_IDS,
} from '@artscii/shared/checks';
import { renderScene } from '../input/samples.ts';
import { cspRefusalOf, refusedRequests } from './collect.ts';
import type {
  Evidence,
  GlyphCanvas,
  InteractionEvidence,
  InteractionWindow,
  MediaEvidence,
  Still,
} from './evidence.ts';
import { judge, RUNTIME_CHECKS } from './index.ts';
import { interaction } from './interaction/index.ts';
import type { RgbImage } from './pixels.ts';
import { rect, solid } from './test-images.ts';

const W = 64;
const H = 36;
const blank = () => solid(W, H, [0, 0, 0]);
/** A frame with a block of `rgb` at column `x`: moving `x` animates it. */
const frame = (x: number, rgb: [number, number, number] = [255, 255, 255]) =>
  rect(blank(), x, 5, 20, 20, rgb);
const still = (image: RgbImage, atMs: number): Still => ({ plannedMs: atMs, atMs, image });

function canvas(over: Partial<GlyphCanvas>): GlyphCanvas {
  return {
    displayArea: 1000,
    text: 0,
    shape: 0,
    effect: 0,
    image: 0,
    background: 0,
    contextType: '2d',
    unverified: [],
    ...over,
  };
}

/** A thin white frame one pixel inside the edges: content that reaches (almost) the whole viewport. */
function framed(img: RgbImage): RgbImage {
  const { width: w, height: h } = img;
  const white: [number, number, number] = [255, 255, 255];
  return rect(
    rect(rect(rect(img, 1, 1, w - 2, 1, white), 1, h - 2, w - 2, 1, white), 1, 1, 1, h - 2, white),
    w - 2,
    1,
    1,
    h - 2,
    white,
  );
}

/** The idle run's stills: a red and a green block that move a little each second. */
function idleStills(): Still[] {
  const full = (x: number) => framed(rect(solid(W, H, [20, 20, 60]), x, 2, 30, 30, [230, 40, 40]));
  return [1, 2, 3, 4, 5].map((s) => {
    const img = full(s * 5);
    rect(img, 40 - s * 3, 10, 10, 10, [40, 200, 60]);
    return still(img, s * 1000);
  });
}

/**
 * The input run's windows, rest, input, rest, ..., rest, with these changed shares: `rest` has one more entry than
 * `input`. Each window is 500 ms, with 1 s of settle before every rest window but the first.
 */
function windows(rest: number[], input: number[]): InteractionWindow[] {
  const out: InteractionWindow[] = [];
  let at = 1000;
  rest.forEach((r, i) => {
    if (i > 0) at += 1000;
    out.push({ kind: 'rest', fromMs: at, toMs: at + 500, changed: r });
    at += 500;
    if (i < input.length) {
      out.push({ kind: 'input', fromMs: at, toMs: at + 500, changed: input[i]! });
      at += 500;
    }
  });
  return out;
}

const repeat = (n: number, v: number) => Array.from({ length: n }, () => v);

/** A seeded generator (mulberry32), so the simulated pieces below are the same on every run. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const segments = (n: number) =>
  Array.from({ length: n }, () => ({ moves: 40, clicked: { x: 10, y: 10 } }));

/** A media piece shown the image: a dull demo, then the scene drawn at the still's size. */
function media(over: Partial<MediaEvidence> = {}): MediaEvidence {
  return {
    before: still(rect(solid(W, H, [10, 10, 10]), 28, 14, 8, 8, [200, 200, 200]), 1000),
    fileInputs: 1,
    accept: 'image/*',
    attempts: [{ sample: 'image', feedAtMs: 1010, stills: [still(renderScene(W, H, 0), 2000)] }],
    exceptions: 0,
    ...over,
  };
}

/** A piece that passes everything: coloured moving glyphs, no errors, 60 fps, flat memory. */
function evidence(over: Partial<Evidence> = {}): Evidence {
  return {
    plan: { ...DEFAULT_CHECK_PLAN, skip: [] },
    stills: idleStills(),
    mainGone: null,
    portrait: still(framed(solid(36, 64, [200, 100, 50])), 2000),
    network: { blocked: [], blockedCount: 0, refused: { count: 0, examples: [] } },
    errors: {
      reported: [],
      reportedCount: 0,
      inPage: { exceptions: 0, rejections: 0, messages: [] },
      consoleErrors: [],
      consoleErrorCount: 0,
    },
    fps: { frames: 300, ms: 5000, startAtMs: 5500 },
    glyph: {
      canvases: [canvas({ text: 900, shape: 50, effect: 300, background: 5000 })],
      dom: { text: 0, shape: 0, image: 0 },
      unverified: {},
      ops: 1234,
    },
    framesAttached: 0,
    memory: { startBytes: 5e6, endBytes: 6e6, startAtMs: 1000, endAtMs: 31_000 },
    interaction: {
      windows: windows(repeat(INTERACTION_TRIALS + 1, 0.02), repeat(INTERACTION_TRIALS, 0.1)),
      segments: segments(INTERACTION_TRIALS),
      exceptions: 0,
    },
    media: media(),
    ...over,
  };
}

const byId = (e: Evidence) => Object.fromEntries(judge(e, []).map((r) => [r.checkId, r]));

describe('runtime rules', () => {
  it('cover every runtime check of the registry, in its order', () => {
    expect(RUNTIME_CHECKS.map(([id]) => id)).toEqual(RUNTIME_CHECK_IDS);
  });

  it('pass a clean, coloured, animated glyph piece', () => {
    const r = byId(evidence());
    for (const id of RUNTIME_CHECK_IDS) expect(r[id]?.status, id).toBe('pass');
  });

  it('no-network fails on a blocked request and on a CSP refusal', () => {
    const blocked = byId(
      evidence({
        network: {
          blocked: [{ url: 'https://cdn.example/x.js', type: 'script' }],
          blockedCount: 1,
          refused: { count: 0, examples: [] },
        },
      }),
    )['no-network'];
    expect(blocked).toMatchObject({ status: 'fail', value: 1 });
    const refused = byId(
      evidence({
        network: { blocked: [], blockedCount: 0, refused: { count: 2, examples: ['a', 'b'] } },
      }),
    )['no-network'];
    expect(refused).toMatchObject({ status: 'fail', value: 2, details: { refusedByCsp: 2 } });
  });

  it('reads one CSP refusal per request from the console, in old and new wording', () => {
    const fetchLines = [
      "Connecting to 'https://cdn.example/lib.js' violates the following Content Security Policy directive: \"connect-src 'none'\". The action has been blocked.",
      "Fetch API cannot load https://cdn.example/lib.js. Refused to connect because it violates the document's Content Security Policy.",
    ];
    expect(fetchLines.map(cspRefusalOf)).toEqual(['refused', 'browser']);
    expect(
      cspRefusalOf(
        'Refused to load the image \'http://x.example/a.png\' because it violates the following Content Security Policy directive: "img-src data:".',
      ),
    ).toBe('refused');
    expect(cspRefusalOf('Failed to load resource: net::ERR_BLOCKED_BY_CLIENT')).toBe('browser');
    expect(
      cspRefusalOf(
        "Refused to evaluate a string as JavaScript because 'unsafe-eval' is not an allowed source of script in the following Content Security Policy directive",
      ),
    ).toBe('browser');
    expect(cspRefusalOf('the piece logged this')).toBe('piece');
  });

  it('counts CSP refusals from the console or the page, whichever saw more', () => {
    const line = "Refused to connect to 'https://x.example/' because it violates ...";
    expect(refusedRequests([line], 1, { missing: 'x' })).toEqual({ count: 1, examples: [line] });
    expect(
      refusedRequests([], 0, { refused: 3, refusedUrls: ['connect-src https://x.example/'] }),
    ).toEqual({ count: 3, examples: ['connect-src https://x.example/'] });
  });

  it('no-errors fails on an exception, also one the piece hid, and warns on console.error', () => {
    const base = evidence().errors;
    const hidden = byId(
      evidence({
        errors: { ...base, inPage: { exceptions: 2, rejections: 1, messages: ['boom'] } },
      }),
    )['no-errors'];
    expect(hidden).toMatchObject({ status: 'fail', value: 3 });
    expect(hidden!.details.hidden).toBeDefined();

    const reported = byId(
      evidence({
        errors: {
          ...base,
          reported: [{ message: 'x is not defined', atMs: 20 }],
          reportedCount: 1,
        },
      }),
    )['no-errors'];
    expect(reported).toMatchObject({ status: 'fail', value: 1 });

    const consoled = byId(
      evidence({ errors: { ...base, consoleErrors: ['careful'], consoleErrorCount: 1 } }),
    )['no-errors'];
    expect(consoled).toMatchObject({ status: 'warn', value: 1 });
  });

  it('renders fails when both stills are blank and warns when one is', () => {
    const e = evidence();
    const blankFirst = [still(blank(), 1000), ...e.stills.slice(1)];
    expect(byId(evidence({ stills: blankFirst })).renders!.status).toBe('warn');
    const allBlank = e.stills.map((s) => still(blank(), s.atMs));
    expect(byId(evidence({ stills: allBlank })).renders).toMatchObject({
      status: 'fail',
      value: 0,
    });
  });

  it('fails renders and warns what was not measured when the main run crashed', () => {
    const reason = 'the page crashed 2.4 s after its load event in the main run';
    const cut = { missing: `${reason}, before this was measured` };
    const gone = (over: Partial<NonNullable<Evidence['mainGone']>>) => ({
      how: 'crashed' as const,
      atMs: 2400,
      reason,
      stillsMissed: 3,
      errorWindowCut: true,
      host: { oomKills: 0, freeMb: 900, totalMb: 4096 },
      ...over,
    });
    const r = byId(
      evidence({
        stills: idleStills().slice(0, 2),
        mainGone: gone({}),
        fps: cut,
        memory: cut,
      }),
    );
    expect(r.renders).toMatchObject({ status: 'fail', value: null });
    expect(r.renders!.details).toMatchObject({
      crashed: reason,
      planned: 5,
      host: { oomKills: 0, freeMb: 900, totalMb: 4096 },
    });
    expect(r.renders!.details.note).toMatch(/checks\/rerun/);
    expect(r.renders!.details.stills).toHaveLength(2);
    for (const id of ['animates', 'colour', 'responsive'] as const) {
      expect(r[id], id).toMatchObject({
        status: 'warn',
        value: null,
        details: { missing: reason },
      });
    }
    expect(r['no-errors']).toMatchObject({
      status: 'warn',
      details: { missing: `${reason}, before the error window ended` },
    });
    expect(r.fps).toMatchObject({ status: 'warn', details: cut });
    expect(r.memory).toMatchObject({ status: 'warn', details: cut });
    // Measured before the crash: their own verdicts.
    expect(r['glyph-medium']!.status).toBe('pass');
    expect(r['no-network']!.status).toBe('pass');

    // An exception seen before the crash still fails no-errors.
    const thrown = byId(
      evidence({
        mainGone: gone({}),
        stills: [],
        errors: {
          ...evidence().errors,
          reported: [{ message: 'boom', atMs: 5 }],
          reportedCount: 1,
        },
      }),
    );
    expect(thrown['no-errors']!.status).toBe('fail');
    expect(thrown.renders).toMatchObject({ status: 'fail', details: { stills: [] } });

    // A crash in the memory window, after every still and the error window: only memory lost its reading.
    const late = byId(
      evidence({
        mainGone: gone({ atMs: 20_000, stillsMissed: 0, errorWindowCut: false }),
        memory: cut,
      }),
    );
    for (const id of ['renders', 'animates', 'colour', 'responsive', 'no-errors'] as const) {
      expect(late[id]!.status, id).toBe('pass');
    }
    expect(late.memory).toMatchObject({ status: 'warn', details: cut });
  });

  it('animates fails when the stills barely change', () => {
    const same = [1, 2, 3].map((s) => still(frame(10), s * 1000));
    expect(byId(evidence({ stills: same })).animates).toMatchObject({ status: 'fail', value: 0 });
    const moving = [1, 2, 3].map((s) => still(frame(s * 10), s * 1000));
    expect(byId(evidence({ stills: moving })).animates!.status).toBe('pass');
  });

  it('fps warns below the threshold, never fails, and warns when it could not count', () => {
    const slow = byId(evidence({ fps: { frames: 50, ms: 5000, startAtMs: 5500 } })).fps!;
    expect(slow).toMatchObject({ status: 'warn', value: 10 });
    expect(FPS_WARN_BELOW).toBeGreaterThan(10);
    expect(byId(evidence({ fps: { frames: 0, ms: 5000, startAtMs: 5500 } })).fps!.status).toBe(
      'warn',
    );
    expect(byId(evidence({ fps: { missing: 'gone' } })).fps).toMatchObject({
      status: 'warn',
      value: null,
    });
  });

  it('glyph-medium passes glyphs with glow, fails arcs, warns on what the hooks could not see', () => {
    const glyph = (canvases: GlyphCanvas[], dom = { text: 0, shape: 0, image: 0 }) => ({
      canvases,
      dom,
      unverified: {},
      ops: 10,
    });
    // Glow arcs are effects: left out of the subject, so glyphs stay the whole of it.
    const glow = byId(evidence({ glyph: glyph([canvas({ text: 400, effect: 5000 })]) }));
    expect(glow['glyph-medium']).toMatchObject({ status: 'pass', value: 1 });

    const arcs = byId(evidence({ glyph: glyph([canvas({ text: 50, shape: 950 })]) }));
    expect(arcs['glyph-medium']).toMatchObject({ status: 'fail', value: 0.05 });

    const mixed = byId(evidence({ glyph: glyph([canvas({ text: 600, shape: 400 })]) }));
    expect(mixed['glyph-medium']).toMatchObject({ status: 'warn', value: 0.6 });

    // DOM text counts as glyphs; a WebGL canvas makes even a high share a warning.
    const dom = byId(
      evidence({
        glyph: glyph([canvas({ text: 1, unverified: ['webgl context'] })], {
          text: 5000,
          shape: 0,
          image: 0,
        }),
      }),
    );
    expect(dom['glyph-medium']!.status).toBe('warn');
    expect(dom['glyph-medium']!.details.unverified).toEqual(['webgl context']);

    const frames = byId(evidence({ framesAttached: 1 }));
    expect(frames['glyph-medium']!.status).toBe('warn');

    const nothing = byId(evidence({ glyph: glyph([]) }));
    expect(nothing['glyph-medium']).toMatchObject({ status: 'warn', value: null });
    expect(byId(evidence({ glyph: { missing: 'no readout' } }))['glyph-medium']!.status).toBe(
      'warn',
    );
  });

  it('colour warns on a monochrome piece', () => {
    const green = [1, 2].map((s) => still(frame(s * 10, [40, 220, 90]), s * 1000));
    expect(byId(evidence({ stills: green })).colour!.status).toBe('warn');
  });

  it('responsive warns when either viewport is mostly empty, or the portrait is missing', () => {
    const small = still(rect(solid(36, 64, [0, 0, 0]), 10, 10, 8, 8, [255, 255, 255]), 2000);
    expect(byId(evidence({ portrait: small })).responsive!.status).toBe('warn');
    expect(byId(evidence({ portrait: { missing: 'no page' } })).responsive!.status).toBe('warn');
  });

  it('memory warns above the growth threshold', () => {
    const grown = {
      startBytes: 5e6,
      endBytes: 5e6 + (MEMORY_WARN_ABOVE_MB + 1) * 1e6,
      startAtMs: 1,
      endAtMs: 2,
    };
    expect(byId(evidence({ memory: grown })).memory).toMatchObject({
      status: 'warn',
      value: MEMORY_WARN_ABOVE_MB + 1,
    });
    expect(byId(evidence({ memory: { missing: 'no CDP' } })).memory!.status).toBe('warn');
  });

  it('interaction passes a reaction, fails without one and warns where it cannot tell', () => {
    const pairs = INTERACTION_TRIALS * (INTERACTION_TRIALS + 1);
    const passed = byId(evidence()).interaction!;
    expect(passed).toMatchObject({ status: 'pass', value: pairs });
    expect(passed.details).toMatchObject({ clicks: 6, moves: 240, pairs, needed: 36 });

    const run = (
      rest: number[],
      input: number[],
      segs: InteractionEvidence['segments'] = segments(INTERACTION_TRIALS),
    ) =>
      byId(
        evidence({
          interaction: { windows: windows(rest, input), segments: segs, exceptions: 0 },
        }),
      ).interaction!;
    const calm = repeat(INTERACTION_TRIALS + 1, 0.02);
    const reacting = repeat(INTERACTION_TRIALS, 0.1);

    expect(run(calm, repeat(INTERACTION_TRIALS, 0.02))).toMatchObject({ status: 'fail', value: 0 });
    // One rest window caught a large burst of the piece's own: its 6 pairs are lost, the reaction still shows.
    const burst = [0.02, 0.02, 0.4, 0.02, 0.02, 0.02, 0.02];
    expect(run(burst, reacting)).toMatchObject({ status: 'pass', value: 36 });
    // ... and three input windows that barely beat a busier rest window: 33 pairs, a warn.
    const busier = [0.02, 0.02, 0.4, 0.02, 0.02, 0.02, 0.06];
    expect(run(busier, [0.1, 0.1, 0.1, 0.07, 0.07, 0.07])).toMatchObject({
      status: 'warn',
      value: 33,
    });
    // Two bursts: a reaction this piece's own motion could explain.
    expect(run([0.02, 0.4, 0.02, 0.02, 0.4, 0.02, 0.02], reacting)).toMatchObject({
      status: 'fail',
      value: 30,
    });
    // Under the floor of 0.5 % of the viewport, and under a quarter of the rest change: not a reaction.
    expect(run(calm, repeat(INTERACTION_TRIALS, 0.024)).status).toBe('fail');
    const busy = repeat(INTERACTION_TRIALS + 1, 0.2);
    expect(run(busy, repeat(INTERACTION_TRIALS, 0.24)).status).toBe('fail');
    expect(run(busy, repeat(INTERACTION_TRIALS, 0.26)).status).toBe('pass');

    // A piece whose motion grows steadily: the alternating windows split the pairs, so no pass.
    const rising = Array.from({ length: 2 * INTERACTION_TRIALS + 1 }, (_, i) => 0.02 + 0.03 * i);
    const risingRun = run(
      rising.filter((_, i) => i % 2 === 0),
      rising.filter((_, i) => i % 2 === 1),
    );
    expect(risingRun.status).toBe('fail');
    expect(risingRun.value).toBeLessThanOrEqual(pairs / 2);

    // Everything changes by itself: no reaction can be seen, so no fail.
    const saturated = run(repeat(INTERACTION_TRIALS + 1, 0.8), repeat(INTERACTION_TRIALS, 0.8));
    expect(saturated.status).toBe('warn');
    expect(saturated.details.saturated).toBeDefined();

    expect(byId(evidence({ interaction: { missing: 'not loaded' } })).interaction).toMatchObject({
      status: 'warn',
      value: null,
    });
    const someInput = segments(INTERACTION_TRIALS).map((s, i) =>
      i === 2 ? { moves: 0, clicked: null } : s,
    );
    const noInput = run(calm, reacting, someInput);
    expect(noInput).toMatchObject({ status: 'warn', value: null });
    expect(noInput.details.missing).toMatch(/5 of 6 trials/);
  });

  it('interaction tells random bursts from a reaction', () => {
    // Simulated pieces, 2000 runs each: a calm ground (0.5-1.5 % changed per window) and, with probability q per
    // window, a burst of its own motion over 5-40 % of the pixels. One ignores the pointer; one adds 8 % of the
    // pixels on input, less than most of its bursts.
    const runs = 2000;
    const base = evidence();
    const rates = (q: number, reaction: number, seed: number) => {
      const r = prng(seed);
      const share = () => 0.005 + 0.01 * r() + (r() < q ? 0.05 + 0.35 * r() : 0);
      const count = { pass: 0, warn: 0 };
      for (let i = 0; i < runs; i++) {
        const rest = Array.from({ length: INTERACTION_TRIALS + 1 }, share);
        const input = Array.from({ length: INTERACTION_TRIALS }, () => share() + reaction);
        // The rule alone: `judge` would run every check 2000 times.
        const { status } = interaction({
          ...base,
          interaction: {
            windows: windows(rest, input),
            segments: segments(INTERACTION_TRIALS),
            exceptions: 0,
          },
        });
        if (status === 'pass' || status === 'warn') count[status] += 1;
      }
      return { pass: count.pass / runs, warn: count.warn / runs };
    };
    for (const [q, seed] of [
      [0.05, 1],
      [0.1, 2],
      [0.3, 3],
      [0.6, 4],
      [0.9, 5],
    ] as const) {
      // The exact bound is 1.75 % for a pass and 5.1 % for a warn or pass; the margin keeps it far lower.
      const ignores = rates(q, 0, seed);
      expect(ignores.pass, `ignores the pointer, q = ${q}`).toBeLessThan(0.01);
      expect(ignores.pass + ignores.warn, `ignores the pointer, q = ${q}`).toBeLessThan(0.02);
      // A reaction shows through rare bursts; frequent bursts larger than it hide it (ADR 0018).
      if (q <= 0.1) expect(rates(q, 0.08, seed + 10).pass, `reacts, q = ${q}`).toBeGreaterThan(0.8);
    }
  });

  it('interaction does not pass a piece that pulses by itself, whatever its period', () => {
    // A piece that ignores the pointer and pulses with period P (a beating heart): the share changed between two
    // stills depends on where in the pulse they fall. With one fixed settle time every trial starts 2.6 s after the
    // last, so for P near 2.6 s / k every input window meets the pulse at one phase and every rest window at another,
    // and such a piece passed up to 4 times in 10. The uneven INTERACTION_SETTLES_MS spread the phases.
    expect(INTERACTION_SETTLES_MS).toHaveLength(INTERACTION_TRIALS);
    expect(Math.min(...INTERACTION_SETTLES_MS)).toBeGreaterThanOrEqual(1600);
    const base = evidence();
    const passRate = (settles: readonly number[]) => {
      let passed = 0;
      let runs = 0;
      for (let periodMs = 400; periodMs <= 3000; periodMs += 10) {
        for (let k = 0; k < 24; k++) {
          const phase = (k * Math.PI) / 24;
          const changed = (from: number, to: number) =>
            0.01 +
            0.05 *
              Math.abs(Math.sin((Math.PI * (to - from)) / periodMs)) *
              Math.abs(Math.cos((Math.PI * (from + to)) / periodMs + phase));
          const out: InteractionWindow[] = [];
          let at = INTERACTION_FIRST_MS;
          const push = (kind: 'rest' | 'input') => {
            const to = at + INTERACTION_WINDOW_MS;
            out.push({ kind, fromMs: at, toMs: to, changed: changed(at, to) });
            at = to;
          };
          for (let trial = 0; trial < INTERACTION_TRIALS; trial++) {
            if (trial > 0) at += settles[trial - 1]!;
            push('rest');
            push('input');
          }
          at += settles[INTERACTION_TRIALS - 1]!;
          push('rest');
          const { status } = interaction({
            ...base,
            interaction: { windows: out, segments: segments(INTERACTION_TRIALS), exceptions: 0 },
          });
          runs += 1;
          if (status === 'pass') passed += 1;
        }
      }
      return passed / runs;
    };
    // The lattice of version 2's first draft, for contrast: the test can see the trap.
    expect(passRate(Array.from({ length: INTERACTION_TRIALS }, () => 1600))).toBeGreaterThan(0.02);
    expect(passRate(INTERACTION_SETTLES_MS)).toBeLessThan(0.0175);
  });

  it('media-input passes the sample, fails without an input, change or likeness', () => {
    const passed = byId(evidence())['media-input']!;
    expect(passed).toMatchObject({ status: 'pass' });
    expect(passed.value).toBeGreaterThan(0.9);

    const none = byId(evidence({ media: media({ fileInputs: 0, attempts: [] }) }))['media-input']!;
    expect(none).toMatchObject({ status: 'fail', value: null, details: { fileInputs: 0 } });

    const before = media().before;
    const unchanged = media({
      attempts: [{ sample: 'image', feedAtMs: 1010, stills: [before] }],
    });
    expect(byId(evidence({ media: unchanged }))['media-input']).toMatchObject({
      status: 'fail',
      value: null,
    });

    // A centred block: the frames changed, but not into the sample.
    const unlike = media({
      attempts: [
        {
          sample: 'image',
          feedAtMs: 1010,
          stills: [still(rect(solid(W, H, [0, 0, 0]), 22, 8, 20, 20, [255, 255, 255]), 2000)],
        },
      ],
    });
    const failed = byId(evidence({ media: unlike }))['media-input']!;
    expect(failed.status).toBe('fail');
    expect(failed.value).toBeLessThan(0.3);

    // Dark glyphs on a light ground: the scene inverted still counts.
    const scene = renderScene(W, H, 0);
    const inverted = { ...scene, data: scene.data.map((v) => 255 - v) };
    const light = media({
      attempts: [{ sample: 'image', feedAtMs: 1010, stills: [still(inverted, 2000)] }],
    });
    expect(byId(evidence({ media: light }))['media-input']!.status).toBe('pass');

    // The image did not show; the video did, at its 2 s frame.
    const video = media({
      accept: null,
      attempts: [
        { sample: 'image', feedAtMs: 1010, stills: unlike.attempts[0]!.stills },
        { sample: 'video', feedAtMs: 2100, stills: [still(renderScene(W, H, 2), 3000)] },
      ],
    });
    const fromVideo = byId(evidence({ media: video }))['media-input']!;
    expect(fromVideo.status).toBe('pass');
    expect(fromVideo.details.best).toMatchObject({ sample: 'video', sceneTimeS: 2 });

    // A piece that ignores the file but happens to look like the scene: it does so without the file too.
    const lookalike = still(renderScene(W, H, 0), 1000);
    const ignores = byId(
      evidence({
        stills: [lookalike, ...idleStills().slice(1)],
        media: media({ before: still(solid(W, H, [10, 10, 10]), 1000) }),
      }),
    )['media-input']!;
    expect(ignores).toMatchObject({ status: 'fail', details: { best: { gain: 0 } } });
    expect(ignores.value).toBeGreaterThan(0.9);

    const unset = media({
      attempts: [{ sample: 'image', feedAtMs: 1010, stills: [], error: 'no such node' }],
    });
    expect(byId(evidence({ media: unset }))['media-input']!.status).toBe('warn');
    expect(byId(evidence({ media: { missing: 'sample missing' } }))['media-input']!.status).toBe(
      'warn',
    );
  });

  it('skips planned n/a checks and turns a rule that throws into a warn', () => {
    const results = judge(evidence(), ['animates', 'memory']);
    expect(results.map((r) => r.checkId)).not.toContain('animates');
    expect(results).toHaveLength(RUNTIME_CHECK_IDS.length - 2);
    // Stills of different sizes make changedShare throw.
    const broken = evidence();
    broken.stills[1] = still(solid(10, 10, [0, 0, 0]), 2000);
    const animates = judge(broken, []).find((r) => r.checkId === 'animates')!;
    expect(animates).toMatchObject({ status: 'warn', value: null });
    expect(animates.details.error).toMatch(/sizes/);
  });

  it('turns a result the server would refuse into a warn, so the other results still upload', () => {
    // An infinite rate is no JSON number; the server's schema refuses the value.
    const odd = byId(evidence({ fps: { frames: Infinity, ms: 5000, startAtMs: 0 } })).fps!;
    expect(odd).toMatchObject({ status: 'warn', value: null });
    expect(odd.details.error).toMatch(/not valid/);
    const huge = evidence();
    huge.errors.consoleErrors = Array.from({ length: 10 }, () => 'x'.repeat(5000));
    huge.errors.consoleErrorCount = 10;
    huge.glyph = {
      canvases: [
        canvas({
          text: 900,
          unverified: Array.from({ length: 500 }, (_, i) => `${i}`.repeat(200)),
        }),
      ],
      dom: { text: 0, shape: 0, image: 0 },
      unverified: {},
      ops: 1,
    };
    const results = byId(huge);
    // clip() keeps console texts short and glyph-medium lists at most 20 clipped reasons: both still upload.
    expect(JSON.stringify(results['no-errors']!.details).length).toBeLessThan(16 * 1024);
    expect(results['glyph-medium']!.details.unverified).toHaveLength(20);
  });
});
