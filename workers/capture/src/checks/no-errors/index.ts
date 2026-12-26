// `no-errors`: uncaught exceptions and unhandled rejections fail, console.error warns, both
// counted from the navigation to the end of the error window. When the page went away before the window ended,
// the exceptions seen until then still fail it; without any, it warns: the rest of the window was never seen.
import { clip, isMissing, outcome, type RuntimeCheck } from '../evidence.ts';

export const noErrors: RuntimeCheck = (e) => {
  const { reported, reportedCount, inPage, consoleErrors, consoleErrorCount } = e.errors;
  // The in-page listener runs before the piece's own handlers, so a piece that cancels its errors still counts.
  const inPageCount = isMissing(inPage) ? 0 : inPage.exceptions + inPage.rejections;
  const exceptions = Math.max(reportedCount, inPageCount);
  const cut = e.mainGone?.errorWindowCut ? e.mainGone.reason : null;
  const status = exceptions > 0 ? 'fail' : consoleErrorCount > 0 || cut !== null ? 'warn' : 'pass';
  return outcome('no-errors', status, exceptions + consoleErrorCount, {
    exceptions,
    consoleErrors: consoleErrorCount,
    windowMs: e.plan.errorWindowMs,
    messages: [
      ...reported
        .slice(0, 10)
        .map((r) => ({ kind: 'exception', atMs: r.atMs, text: clip(r.message) })),
      ...(isMissing(inPage) || reportedCount > 0
        ? []
        : inPage.messages
            .slice(0, 10)
            .map((m) => ({ kind: 'exception', atMs: null, text: clip(m) }))),
      ...consoleErrors
        .slice(0, 10)
        .map((m) => ({ kind: 'console.error', atMs: null, text: clip(m) })),
    ],
    ...(isMissing(inPage) ? { inPageListener: inPage.missing } : {}),
    ...(cut !== null ? { missing: `${cut}, before the error window ended` } : {}),
    ...(inPageCount > reportedCount
      ? { hidden: 'the piece cancelled some error events, so Chromium did not report them' }
      : {}),
  });
};
