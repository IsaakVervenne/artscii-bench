// Runs in the piece's page before any of its scripts (checks/collect.ts). Plain browser JavaScript, read as text.
// Its listeners are the first on the window, in the capture phase, so they see every trusted `error` and
// `unhandledrejection` event even when the piece's own handler cancels it to keep it off the console. Synthetic
// events (`isTrusted` false) and resource load errors (not an ErrorEvent) are not exceptions and are skipped.
//
// It also counts `securitypolicyviolation` events for a URL, for `no-network`: behind the render origin's CSP a
// fetch or an image from another host is refused by the browser before it becomes a request, so the guard in
// Node never sees it.
function artsciiErrorListener(READOUT) {
  'use strict';
  const apply = Reflect.apply;
  const add = EventTarget.prototype.addEventListener;
  const message = Object.getOwnPropertyDescriptor(ErrorEvent.prototype, 'message').get;
  const blockedURI = Object.getOwnPropertyDescriptor(
    SecurityPolicyViolationEvent.prototype,
    'blockedURI',
  ).get;
  const directive = Object.getOwnPropertyDescriptor(
    SecurityPolicyViolationEvent.prototype,
    'effectiveDirective',
  ).get;
  // Not a request: inline code, eval and Trusted Types are CSP checks without a URL.
  const notUrl = {
    inline: 1,
    eval: 1,
    'wasm-eval': 1,
    'trusted-types-policy': 1,
    'trusted-types-sink': 1,
  };
  const stringify = JSON.stringify;
  const slice = String.prototype.slice;
  const toStr = String;
  const win = window;
  let exceptions = 0;
  let rejections = 0;
  const messages = [];
  let refused = 0;
  const refusedUrls = [];
  apply(add, win, [
    'error',
    (event) => {
      if (event.isTrusted !== true) return;
      let text;
      try {
        text = apply(message, event, []);
      } catch {
        return;
      }
      exceptions += 1;
      if (messages.length < 10) messages[messages.length] = apply(slice, toStr(text), [0, 300]);
    },
    true,
  ]);
  apply(add, win, [
    'unhandledrejection',
    (event) => {
      if (event.isTrusted === true) rejections += 1;
    },
    true,
  ]);
  apply(add, win, [
    'securitypolicyviolation',
    (event) => {
      if (event.isTrusted !== true) return;
      let uri;
      let dir;
      try {
        uri = toStr(apply(blockedURI, event, []));
        dir = toStr(apply(directive, event, []));
      } catch {
        return;
      }
      if (notUrl[uri] === 1 || uri === '') return;
      refused += 1;
      if (refusedUrls.length < 10)
        refusedUrls[refusedUrls.length] = dir + ' ' + apply(slice, uri, [0, 200]);
    },
    true,
  ]);
  Object.defineProperty(win, READOUT, {
    value: () => stringify({ exceptions, rejections, messages, refused, refusedUrls }),
    writable: false,
    configurable: false,
    enumerable: false,
  });
}
