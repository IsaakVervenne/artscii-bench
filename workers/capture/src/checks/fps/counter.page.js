// Runs in the piece's page before any of its scripts (checks/collect.ts). Plain browser JavaScript, read as text.
// Its own requestAnimationFrame loop counts the frames the browser delivers; a piece that blocks the main thread
// lowers it, and nothing the piece does later can raise it. The readout returns a JSON string of the count and
// the page clock.
function artsciiFpsCounter(READOUT) {
  'use strict';
  const apply = Reflect.apply;
  const raf = requestAnimationFrame;
  const perf = performance;
  const now = Performance.prototype.now;
  const stringify = JSON.stringify;
  const win = window;
  let frames = 0;
  const tick = () => {
    frames += 1;
    apply(raf, win, [tick]);
  };
  apply(raf, win, [tick]);
  Object.defineProperty(win, READOUT, {
    value: () => stringify({ frames, now: apply(now, perf, []) }),
    writable: false,
    configurable: false,
    enumerable: false,
  });
}
