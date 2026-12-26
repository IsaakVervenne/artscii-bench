// Runs in the piece's page before any of its scripts (context.addInitScript, checks/collect.ts), in every frame.
// Plain browser JavaScript: it is read as text and never imported. See glyph-medium/index.ts for the rule and
// ADR 0014 for what a hostile page can and cannot do to it.
//
// It wraps the 2D canvas drawing calls and keeps, per canvas, an estimate of the area drawn as text, as shapes,
// as effects (shapes under blur or an additive blend), as images and as background (fills of almost the whole
// canvas). A drawImage of a canvas passes that canvas's mix on, so a glyph atlas or a pre-rendered text canvas
// counts as text. The page gets nothing new: no binding to the worker, no network, one read-only function under
// a random name that returns a copy of the counts as a JSON string.
//
// Everything it calls later is taken from the built-ins now, before the piece runs, so a piece that replaces a
// prototype method afterwards does not change what a cooperative piece is credited with. A piece built to fool
// the hooks still can: JSON.stringify calls any `toJSON` it finds on a prototype, so the readout's text is the
// piece's to choose. The worker caps and validates it (checks/readouts.ts) and trusts it with this check only.

function artsciiGlyphHooks(READOUT, WINDOW_MS, MAX_LEDGERS) {
  'use strict';
  const apply = Reflect.apply;
  const defineProperty = Object.defineProperty;
  const describe = Object.getOwnPropertyDescriptor;
  const stringify = JSON.stringify;
  const WM = WeakMap;
  const wmGet = WM.prototype.get;
  const wmSet = WM.prototype.set;
  const MapCtor = Map;
  const mapGet = MapCtor.prototype.get;
  const mapSet = MapCtor.prototype.set;
  const abs = Math.abs;
  const min = Math.min;
  const max = Math.max;
  const sqrt = Math.sqrt;
  const parseF = Number.parseFloat;
  const toStr = String;
  const strIndexOf = String.prototype.indexOf;
  const strToLower = String.prototype.toLowerCase;
  const reExec = RegExp.prototype.exec;
  const promiseThen = Promise.prototype.then;
  const setTimer = setTimeout;
  const win = window;

  const getter = (proto, name) => {
    const d = proto ? describe(proto, name) : undefined;
    return d && d.get ? d.get : null;
  };
  const read = (get, self) => (get ? apply(get, self, []) : undefined);
  const wget = (m, k) => apply(wmGet, m, [k]);
  const wset = (m, k, v) => apply(wmSet, m, [k, v]);
  const lower = (s) => apply(strToLower, s, []);
  const has = (s, part) => apply(strIndexOf, s, [part]) >= 0;

  let recording = true;
  apply(setTimer, win, [
    () => {
      recording = false;
    },
    WINDOW_MS,
  ]);

  const ledgers = new WM(); // canvas or OffscreenCanvas -> ledger
  const tags = new WM(); // CanvasPattern or ImageBitmap -> ledger whose mix it carries
  const paths = new WM(); // context or Path2D -> bounding box of the current path
  const allLedgers = [];
  const unverified = {};
  let ops = 0;
  const flag = (kind) => {
    unverified[kind] = (unverified[kind] || 0) + 1;
  };

  const newLedger = (canvas, kind) => ({
    canvas,
    kind,
    text: 0,
    shape: 0,
    effect: 0,
    image: 0,
    background: 0,
    contextType: null,
    unverified: {},
    pending: null,
  });
  /** A bitmap from an <img>, a video or a worker: all image, or unknown. */
  const IMAGE_LEDGER = newLedger(null, 'image');
  IMAGE_LEDGER.image = 1;

  const htmlCanvas = typeof HTMLCanvasElement === 'function' ? HTMLCanvasElement.prototype : null;
  const offCanvas = typeof OffscreenCanvas === 'function' ? OffscreenCanvas.prototype : null;
  const htmlW = getter(htmlCanvas, 'width');
  const htmlH = getter(htmlCanvas, 'height');
  const offW = getter(offCanvas, 'width');
  const offH = getter(offCanvas, 'height');
  const bitmapW = getter(typeof ImageBitmap === 'function' ? ImageBitmap.prototype : null, 'width');
  const imageDataW = getter(typeof ImageData === 'function' ? ImageData.prototype : null, 'width');
  const imageDataH = getter(typeof ImageData === 'function' ? ImageData.prototype : null, 'height');

  const ledgerOf = (canvas, kind) => {
    let l = wget(ledgers, canvas);
    if (!l) {
      l = newLedger(canvas, kind);
      wset(ledgers, canvas, l);
      if (allLedgers.length < MAX_LEDGERS) allLedgers[allLedgers.length] = l;
    }
    return l;
  };
  const sizeOf = (l) => {
    try {
      if (l.kind === 'html') return read(htmlW, l.canvas) * read(htmlH, l.canvas);
      if (l.kind === 'offscreen') return read(offW, l.canvas) * read(offH, l.canvas);
    } catch {
      // not the kind we thought; fall through
    }
    return 0;
  };
  const isBitmap = (x) => {
    try {
      read(bitmapW, x);
      return bitmapW !== null;
    } catch {
      return false;
    }
  };

  const commit = (l) => {
    if (l.pending) {
      l.shape += l.pending.area;
      l.pending = null;
    }
  };
  /** Adds `area` to `l` in the mix of `source` (a canvas's ledger), so drawn text stays text. */
  const spread = (l, area, source) => {
    const total = source.text + source.shape + source.effect + source.image + source.background;
    if (total <= 0) return false;
    l.text += (area * source.text) / total;
    l.shape += (area * source.shape) / total;
    l.effect += (area * source.effect) / total;
    l.image += (area * source.image) / total;
    l.background += (area * source.background) / total;
    return true;
  };

  const DOMMatrixRO = typeof DOMMatrixReadOnly === 'function' ? DOMMatrixReadOnly.prototype : null;
  const mA = getter(DOMMatrixRO, 'a');
  const mB = getter(DOMMatrixRO, 'b');
  const mC = getter(DOMMatrixRO, 'c');
  const mD = getter(DOMMatrixRO, 'd');
  const mE = getter(DOMMatrixRO, 'e');
  const mF = getter(DOMMatrixRO, 'f');

  const fontCache = new MapCtor();
  const FONT_PX = /(\d+(?:\.\d+)?)(px|pt|em|rem)/;
  const fontPx = (font) => {
    let px = apply(mapGet, fontCache, [font]);
    if (px === undefined) {
      const m = apply(reExec, FONT_PX, [font]);
      px = 10;
      if (m) {
        const n = parseF(m[1]);
        px = m[2] === 'pt' ? (n * 4) / 3 : m[2] === 'px' ? n : n * 16;
      }
      apply(mapSet, fontCache, [font, px]);
    }
    return px;
  };

  const ADDITIVE = { lighter: 1, 'plus-lighter': 1, screen: 1, 'color-dodge': 1 };

  function install(proto, canvasKind) {
    if (!proto) return;
    const canvasOf = getter(proto, 'canvas');
    const fontGet = getter(proto, 'font');
    const alphaGet = getter(proto, 'globalAlpha');
    const compGet = getter(proto, 'globalCompositeOperation');
    const blurGet = getter(proto, 'shadowBlur');
    const filterGet = getter(proto, 'filter');
    const fillStyleGet = getter(proto, 'fillStyle');
    const lineWidthGet = getter(proto, 'lineWidth');
    const getTransform = proto.getTransform;

    const state = (ctx) => {
      const canvas = read(canvasOf, ctx);
      const l = ledgerOf(canvas, canvasKind);
      return l;
    };
    const transform = (ctx) => {
      const m = apply(getTransform, ctx, []);
      return [read(mA, m), read(mB, m), read(mC, m), read(mD, m), read(mE, m), read(mF, m)];
    };
    const areaScale = (t) => abs(t[0] * t[3] - t[1] * t[2]);
    const effectOn = (ctx) => {
      if (read(blurGet, ctx) > 0) return true;
      if (ADDITIVE[read(compGet, ctx)] === 1) return true;
      const filter = filterGet ? read(filterGet, ctx) : 'none';
      return typeof filter === 'string' && has(filter, 'blur');
    };
    const box = (key) => {
      let b = wget(paths, key);
      if (!b) {
        b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity, unknown: false };
        wset(paths, key, b);
      }
      return b;
    };
    const extend = (b, x, y, r) => {
      if (x - r < b.x0) b.x0 = x - r;
      if (y - r < b.y0) b.y0 = y - r;
      if (x + r > b.x1) b.x1 = x + r;
      if (y + r > b.y1) b.y1 = y + r;
    };
    const boxArea = (b, canvasArea) => {
      if (b.unknown) return canvasArea * 0.25;
      if (b.x1 < b.x0 || b.y1 < b.y0) return 0;
      return (b.x1 - b.x0) * (b.y1 - b.y0);
    };

    const wrap = (target, name, before) => {
      const original = target && target[name];
      if (typeof original !== 'function') return;
      const wrapped = {
        [name]() {
          if (recording) {
            try {
              before(this, arguments);
            } catch {
              // An accounting slip must never break the piece.
            }
          }
          return apply(original, this, arguments);
        },
      }[name];
      defineProperty(target, name, { value: wrapped, writable: true, configurable: true });
    };

    // Path building: one bounding box per context (beginPath resets it) and per Path2D.
    const pathMethods = (target, keyOf) => {
      const pt = (n) => (self, a) => {
        const b = box(keyOf(self));
        for (let i = 0; i + 1 < n; i += 2) extend(b, a[i], a[i + 1], 0);
      };
      wrap(target, 'moveTo', pt(2));
      wrap(target, 'lineTo', pt(2));
      wrap(target, 'bezierCurveTo', pt(6));
      wrap(target, 'quadraticCurveTo', pt(4));
      wrap(target, 'arcTo', (self, a) => {
        const b = box(keyOf(self));
        extend(b, a[0], a[1], 0);
        extend(b, a[2], a[3], 0);
      });
      wrap(target, 'arc', (self, a) => extend(box(keyOf(self)), a[0], a[1], abs(a[2])));
      wrap(target, 'ellipse', (self, a) =>
        extend(box(keyOf(self)), a[0], a[1], max(abs(a[2]), abs(a[3]))),
      );
      const rect = (self, a) => {
        const b = box(keyOf(self));
        extend(b, a[0], a[1], 0);
        extend(b, a[0] + a[2], a[1] + a[3], 0);
      };
      wrap(target, 'rect', rect);
      wrap(target, 'roundRect', rect);
    };
    pathMethods(proto, (ctx) => ctx);
    wrap(proto, 'beginPath', (ctx) => {
      wset(paths, ctx, {
        x0: Infinity,
        y0: Infinity,
        x1: -Infinity,
        y1: -Infinity,
        unknown: false,
      });
    });

    const shapeOp = (ctx, area, isFill) => {
      const l = state(ctx);
      ops += 1;
      if (read(alphaGet, ctx) === 0) return;
      commit(l);
      const canvasArea = sizeOf(l);
      const a = canvasArea > 0 ? min(area, canvasArea) : area;
      if (isFill && canvasArea > 0 && a >= canvasArea * 0.9) {
        l.background += a;
        return;
      }
      if (effectOn(ctx)) {
        l.effect += a;
        return;
      }
      const style = isFill ? read(fillStyleGet, ctx) : null;
      const pattern = style && typeof style === 'object' ? wget(tags, style) : undefined;
      if (pattern && spread(l, a, pattern)) return;
      l.shape += a;
    };
    const pathArea = (ctx, a, stroke) => {
      const t = transform(ctx);
      const path = a[0] && typeof a[0] === 'object' ? a[0] : ctx;
      const b = wget(paths, path) || { x0: 0, y0: 0, x1: -1, y1: -1, unknown: !!a[0] };
      const l = state(ctx);
      let area = boxArea(b, sizeOf(l) / max(areaScale(t), 1e-9));
      if (stroke && !b.unknown) {
        // A thin outline covers far less than its box: perimeter times line width, at most the box.
        const w = max(1, read(lineWidthGet, ctx) || 1);
        area = min(area, 2 * (b.x1 - b.x0 + (b.y1 - b.y0)) * w);
      }
      return area * areaScale(t);
    };
    wrap(proto, 'fill', (ctx, a) => shapeOp(ctx, pathArea(ctx, a, false), true));
    wrap(proto, 'stroke', (ctx, a) => shapeOp(ctx, pathArea(ctx, a, true), false));
    wrap(proto, 'strokeRect', (ctx, a) => {
      const t = transform(ctx);
      const w = max(1, read(lineWidthGet, ctx) || 1);
      shapeOp(ctx, min(abs(a[2] * a[3]), 2 * (abs(a[2]) + abs(a[3])) * w) * areaScale(t), false);
    });
    wrap(proto, 'fillRect', (ctx, a) => {
      const l = state(ctx);
      ops += 1;
      if (read(alphaGet, ctx) === 0) return;
      const t = transform(ctx);
      const area = abs(a[2] * a[3]) * areaScale(t);
      const canvasArea = sizeOf(l);
      if (canvasArea > 0 && area >= canvasArea * 0.9) {
        commit(l);
        l.background += min(area, canvasArea);
        return;
      }
      if (effectOn(ctx)) {
        commit(l);
        l.effect += area;
        return;
      }
      const style = read(fillStyleGet, ctx);
      const pattern = style && typeof style === 'object' ? wget(tags, style) : undefined;
      if (pattern) {
        commit(l);
        if (spread(l, area, pattern)) return;
      }
      // A rectangle right under the next glyph is that glyph's cell background (a coloured terminal cell); one
      // that no glyph lands on is a shape. Decided when the next drawing call comes.
      commit(l);
      const x = a[0] * t[0] + a[1] * t[2] + t[4];
      const y = a[0] * t[1] + a[1] * t[3] + t[5];
      const w = a[2] * t[0];
      const h = a[3] * t[3];
      l.pending = {
        area,
        x0: min(x, x + w),
        y0: min(y, y + h),
        x1: max(x, x + w),
        y1: max(y, y + h),
      };
    });

    const textOp = (ctx, a) => {
      const l = state(ctx);
      ops += 1;
      if (read(alphaGet, ctx) === 0) return;
      const text = toStr(a[0]);
      let glyphs = 0;
      for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (c !== ' ' && c !== '\t' && c !== '\n' && c !== ' ') glyphs += 1;
      }
      if (glyphs === 0) return;
      const px = fontPx(read(fontGet, ctx));
      const t = transform(ctx);
      const x = a[1] * t[0] + a[2] * t[2] + t[4];
      const y = a[1] * t[1] + a[2] * t[3] + t[5];
      const p = l.pending;
      if (p) {
        const pad = px * sqrt(areaScale(t));
        if (x >= p.x0 - pad && x <= p.x1 + pad && y >= p.y0 - pad && y <= p.y1 + pad) {
          l.background += p.area;
          l.pending = null;
        } else {
          commit(l);
        }
      }
      let area = glyphs * px * px * 0.6 * areaScale(t);
      if (typeof a[3] === 'number' && a[3] >= 0) area = min(area, a[3] * px * areaScale(t));
      // Text far outside the canvas draws nothing.
      const w =
        l.kind === 'html'
          ? read(htmlW, l.canvas)
          : l.kind === 'offscreen'
            ? read(offW, l.canvas)
            : 0;
      const h =
        l.kind === 'html'
          ? read(htmlH, l.canvas)
          : l.kind === 'offscreen'
            ? read(offH, l.canvas)
            : 0;
      const reach = glyphs * px * 2 * sqrt(areaScale(t));
      if (w > 0 && (x > w + reach || x < -reach || y < -reach || y > h + reach)) return;
      l.text += area;
    };
    wrap(proto, 'fillText', textOp);
    wrap(proto, 'strokeText', textOp);

    wrap(proto, 'drawImage', (ctx, a) => {
      const l = state(ctx);
      ops += 1;
      if (read(alphaGet, ctx) === 0) return;
      commit(l);
      const src = a[0];
      const source =
        (src && typeof src === 'object' && (wget(ledgers, src) || wget(tags, src))) || null;
      let dw;
      let dh;
      if (a.length >= 9) {
        dw = a[7];
        dh = a[8];
      } else if (a.length >= 5) {
        dw = a[3];
        dh = a[4];
      } else if (source && source.canvas) {
        const s =
          source.kind === 'html'
            ? [read(htmlW, src), read(htmlH, src)]
            : [read(offW, src), read(offH, src)];
        dw = s[0];
        dh = s[1];
      } else {
        dw = src && src.width;
        dh = src && src.height;
      }
      const t = transform(ctx);
      const canvasArea = sizeOf(l);
      let area = abs((+dw || 0) * (+dh || 0)) * areaScale(t);
      if (canvasArea > 0) area = min(area, canvasArea);
      if (source && source !== IMAGE_LEDGER) {
        if (source.contextType && source.contextType !== '2d') {
          flag(`drawImage from a ${source.contextType} canvas`);
          l.unverified[`drawImage from a ${source.contextType} canvas`] = 1;
          l.image += area;
          return;
        }
        spread(l, area, source);
        return;
      }
      if (!source && isBitmap(src)) {
        // An ImageBitmap the page did not make from a canvas here: drawn in a worker, most likely.
        flag('drawImage of a bitmap from a worker');
        l.unverified['drawImage of a bitmap from a worker'] = 1;
      }
      l.image += area;
    });
    wrap(proto, 'putImageData', (ctx, a) => {
      const l = state(ctx);
      ops += 1;
      commit(l);
      const area = read(imageDataW, a[0]) * read(imageDataH, a[0]);
      const canvasArea = sizeOf(l);
      // Rewriting (almost) the whole canvas is a post effect, such as a blur or a fade.
      if (canvasArea > 0 && area >= canvasArea * 0.9) l.effect += canvasArea;
      else l.image += area;
    });
    const createPattern = proto.createPattern;
    if (typeof createPattern === 'function') {
      defineProperty(proto, 'createPattern', {
        value: {
          createPattern() {
            const pattern = apply(createPattern, this, arguments);
            try {
              const src = arguments[0];
              const source =
                src && typeof src === 'object' && (wget(ledgers, src) || wget(tags, src));
              if (pattern && typeof pattern === 'object')
                wset(tags, pattern, source || IMAGE_LEDGER);
            } catch {
              // never break the piece
            }
            return pattern;
          },
        }.createPattern,
        writable: true,
        configurable: true,
      });
    }
  }

  install(
    typeof CanvasRenderingContext2D === 'function' ? CanvasRenderingContext2D.prototype : null,
    'html',
  );
  install(
    typeof OffscreenCanvasRenderingContext2D === 'function'
      ? OffscreenCanvasRenderingContext2D.prototype
      : null,
    'offscreen',
  );
  if (typeof Path2D === 'function') {
    const p2 = Path2D.prototype;
    // A Path2D made from an SVG path string or another path has a box the hooks never saw.
    const box = (path) => {
      let b = wget(paths, path);
      if (!b) {
        b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity, unknown: false };
        wset(paths, path, b);
      }
      return b;
    };
    const ext = (path, x, y, r) => {
      const b = box(path);
      if (x - r < b.x0) b.x0 = x - r;
      if (y - r < b.y0) b.y0 = y - r;
      if (x + r > b.x1) b.x1 = x + r;
      if (y + r > b.y1) b.y1 = y + r;
    };
    const wrapP = (name, before) => {
      const original = p2[name];
      if (typeof original !== 'function') return;
      defineProperty(p2, name, {
        value: {
          [name]() {
            if (recording) {
              try {
                before(this, arguments);
              } catch {
                // never break the piece
              }
            }
            return apply(original, this, arguments);
          },
        }[name],
        writable: true,
        configurable: true,
      });
    };
    wrapP('moveTo', (p, a) => ext(p, a[0], a[1], 0));
    wrapP('lineTo', (p, a) => ext(p, a[0], a[1], 0));
    wrapP('bezierCurveTo', (p, a) => {
      ext(p, a[0], a[1], 0);
      ext(p, a[2], a[3], 0);
      ext(p, a[4], a[5], 0);
    });
    wrapP('quadraticCurveTo', (p, a) => {
      ext(p, a[0], a[1], 0);
      ext(p, a[2], a[3], 0);
    });
    wrapP('arcTo', (p, a) => {
      ext(p, a[0], a[1], 0);
      ext(p, a[2], a[3], 0);
    });
    wrapP('arc', (p, a) => ext(p, a[0], a[1], abs(a[2])));
    wrapP('ellipse', (p, a) => ext(p, a[0], a[1], max(abs(a[2]), abs(a[3]))));
    wrapP('rect', (p, a) => {
      ext(p, a[0], a[1], 0);
      ext(p, a[0] + a[2], a[1] + a[3], 0);
    });
    wrapP('roundRect', (p, a) => {
      ext(p, a[0], a[1], 0);
      ext(p, a[0] + a[2], a[1] + a[3], 0);
    });
    wrapP('addPath', (p) => {
      box(p).unknown = true;
    });
  }

  // Which canvases exist, and which kind of context each one got.
  const contextHook = (proto, kind) => {
    if (!proto || typeof proto.getContext !== 'function') return;
    const original = proto.getContext;
    defineProperty(proto, 'getContext', {
      value: {
        getContext() {
          const ctx = apply(original, this, arguments);
          try {
            const type = lower(toStr(arguments[0]));
            const l = ledgerOf(this, kind);
            if (ctx && !l.contextType) l.contextType = type === '2d' ? '2d' : type;
            if (type !== '2d' && ctx) {
              flag(`${type} context`);
              l.unverified[`${type} context`] = 1;
            }
          } catch {
            // never break the piece
          }
          return ctx;
        },
      }.getContext,
      writable: true,
      configurable: true,
    });
  };
  contextHook(htmlCanvas, 'html');
  contextHook(offCanvas, 'offscreen');

  if (htmlCanvas && typeof htmlCanvas.transferControlToOffscreen === 'function') {
    const original = htmlCanvas.transferControlToOffscreen;
    defineProperty(htmlCanvas, 'transferControlToOffscreen', {
      value: {
        transferControlToOffscreen() {
          try {
            const l = ledgerOf(this, 'html');
            l.contextType = l.contextType || 'offscreen-transfer';
            l.unverified['drawn from a worker (transferControlToOffscreen)'] = 1;
            flag('transferControlToOffscreen');
          } catch {
            // never break the piece
          }
          return apply(original, this, arguments);
        },
      }.transferControlToOffscreen,
      writable: true,
      configurable: true,
    });
  }
  if (offCanvas && typeof offCanvas.transferToImageBitmap === 'function') {
    const original = offCanvas.transferToImageBitmap;
    defineProperty(offCanvas, 'transferToImageBitmap', {
      value: {
        transferToImageBitmap() {
          const bitmap = apply(original, this, arguments);
          try {
            const l = wget(ledgers, this);
            if (bitmap && l) wset(tags, bitmap, l);
          } catch {
            // never break the piece
          }
          return bitmap;
        },
      }.transferToImageBitmap,
      writable: true,
      configurable: true,
    });
  }
  if (typeof createImageBitmap === 'function') {
    const original = createImageBitmap;
    const hooked = {
      createImageBitmap() {
        const promise = apply(original, win, arguments);
        try {
          const src = arguments[0];
          const source =
            (src && typeof src === 'object' && (wget(ledgers, src) || wget(tags, src))) ||
            IMAGE_LEDGER;
          apply(promiseThen, promise, [
            (bitmap) => {
              if (bitmap && typeof bitmap === 'object') wset(tags, bitmap, source);
            },
            () => {},
          ]);
        } catch {
          // never break the piece
        }
        return promise;
      },
    }.createImageBitmap;
    defineProperty(win, 'createImageBitmap', { value: hooked, writable: true, configurable: true });
  }
  const bitmapRenderer =
    typeof ImageBitmapRenderingContext === 'function'
      ? ImageBitmapRenderingContext.prototype
      : null;
  if (bitmapRenderer && typeof bitmapRenderer.transferFromImageBitmap === 'function') {
    const original = bitmapRenderer.transferFromImageBitmap;
    const canvasOf = getter(bitmapRenderer, 'canvas');
    defineProperty(bitmapRenderer, 'transferFromImageBitmap', {
      value: {
        transferFromImageBitmap() {
          try {
            const canvas = read(canvasOf, this);
            const l = ledgerOf(canvas, 'html');
            const source = arguments[0] && wget(tags, arguments[0]);
            if (!source || !spread(l, sizeOf(l), source)) {
              l.unverified['bitmaprenderer with a bitmap from elsewhere'] = 1;
              flag('bitmaprenderer with a bitmap from elsewhere');
            }
          } catch {
            // never break the piece
          }
          return apply(original, this, arguments);
        },
      }.transferFromImageBitmap,
      writable: true,
      configurable: true,
    });
  }

  // ---- The readout: called by the worker through page.evaluate, never by the hooks themselves ----

  const doc = document;
  const docProto = Document.prototype;
  const elProto = Element.prototype;
  const nodeProto = Node.prototype;
  const createTreeWalker = docProto.createTreeWalker;
  const nextNode = TreeWalker.prototype.nextNode;
  const createRange = docProto.createRange;
  const selectNodeContents = Range.prototype.selectNodeContents;
  const rangeRects = Range.prototype.getClientRects;
  const elRect = elProto.getBoundingClientRect;
  const querySelectorAll = docProto.querySelectorAll;
  const listLength = getter(NodeList.prototype, 'length');
  const rectListLength = getter(DOMRectList.prototype, 'length');
  const rectX = getter(DOMRectReadOnly.prototype, 'x');
  const rectY = getter(DOMRectReadOnly.prototype, 'y');
  const rectW = getter(DOMRectReadOnly.prototype, 'width');
  const rectH = getter(DOMRectReadOnly.prototype, 'height');
  const isConnected = getter(nodeProto, 'isConnected');
  const parentNode = getter(nodeProto, 'parentNode');
  const charData = getter(CharacterData.prototype, 'data');
  const localName = getter(elProto, 'localName');
  const body = getter(docProto, 'body');
  const getStyle = getComputedStyle;
  const styleValue = CSSStyleDeclaration.prototype.getPropertyValue;
  const innerW = getter(win, 'innerWidth') || getter(Object.getPrototypeOf(win), 'innerWidth');
  const innerH = getter(win, 'innerHeight') || getter(Object.getPrototypeOf(win), 'innerHeight');
  const listItem = NodeList.prototype.item;
  const rectItem = DOMRectList.prototype.item;
  const NOT_TEXT = { script: 1, style: 1, noscript: 1, template: 1, title: 1, textarea: 1 };
  const MAX_TEXT_NODES = 20000;

  function readout() {
    const vw = read(innerW, win) || 0;
    const vh = read(innerH, win) || 0;
    const clipped = (r) => {
      const x = read(rectX, r);
      const y = read(rectY, r);
      const w = max(0, min(x + read(rectW, r), vw) - max(x, 0));
      const h = max(0, min(y + read(rectH, r), vh) - max(y, 0));
      return w * h;
    };
    const visible = (el) => {
      const style = apply(getStyle, win, [el]);
      return (
        apply(styleValue, style, ['visibility']) !== 'hidden' &&
        apply(styleValue, style, ['display']) !== 'none' &&
        parseF(apply(styleValue, style, ['opacity'])) !== 0
      );
    };
    const elementsArea = (selector) => {
      const list = apply(querySelectorAll, doc, [selector]);
      let area = 0;
      const n = min(read(listLength, list), 5000);
      for (let i = 0; i < n; i++) {
        const el = apply(listItem, list, [i]);
        if (visible(el)) area += clipped(apply(elRect, el, []));
      }
      return area;
    };

    const canvases = [];
    for (let i = 0; i < allLedgers.length; i++) {
      const l = allLedgers[i];
      commit(l);
      if (l.kind !== 'html' || !read(isConnected, l.canvas)) continue;
      const displayArea = visible(l.canvas) ? clipped(apply(elRect, l.canvas, [])) : 0;
      if (displayArea <= 0) continue;
      const reasons = [];
      for (const k in l.unverified) reasons[reasons.length] = k;
      canvases[canvases.length] = {
        displayArea,
        text: l.text,
        shape: l.shape,
        effect: l.effect,
        image: l.image,
        background: l.background,
        contextType: l.contextType,
        unverified: reasons,
      };
    }

    let domText = 0;
    const root = read(body, doc);
    if (root) {
      const walker = apply(createTreeWalker, doc, [root, 4]);
      const range = apply(createRange, doc, []);
      for (let n = 0, node = apply(nextNode, walker, []); node && n < MAX_TEXT_NODES; n++) {
        const data = read(charData, node);
        const parent = read(parentNode, node);
        let skip = !data || !parent;
        if (!skip) {
          let blank = true;
          for (let i = 0; i < data.length && blank; i++) {
            const c = data[i];
            if (c !== ' ' && c !== '\n' && c !== '\t' && c !== '\r' && c !== ' ') blank = false;
          }
          skip = blank || NOT_TEXT[read(localName, parent)] === 1 || !visible(parent);
        }
        if (!skip) {
          apply(selectNodeContents, range, [node]);
          const rects = apply(rangeRects, range, []);
          const m = read(rectListLength, rects);
          for (let i = 0; i < m; i++) domText += clipped(apply(rectItem, rects, [i]));
        }
        node = apply(nextNode, walker, []);
      }
    }
    const svgText = elementsArea('svg text');
    const svgShapes = elementsArea(
      'svg circle, svg ellipse, svg path, svg polygon, svg polyline, svg rect, svg line',
    );
    const images = elementsArea('img, video, picture, object, embed, svg image');

    return stringify({
      canvases,
      dom: { text: domText + svgText, shape: svgShapes, image: images },
      unverified,
      ops,
      recording,
    });
  }

  defineProperty(win, READOUT, {
    value: readout,
    writable: false,
    configurable: false,
    enumerable: false,
  });
}
