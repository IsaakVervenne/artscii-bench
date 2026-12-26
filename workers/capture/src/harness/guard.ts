import type { BrowserContext } from 'playwright-core';

/** A request the guard stopped. */
export interface BlockedRequest {
  url: string;
  /** Playwright's resource type (`fetch`, `image`, `document`, ...) or `websocket`. */
  type: string;
}

/** Enough to show the guard worked; a page that loops on fetch should not grow the list without end. */
export const MAX_BLOCKED_RECORDED = 200;

export interface NetworkLog {
  /** The first MAX_BLOCKED_RECORDED blocked requests. */
  blocked: BlockedRequest[];
  /** All blocked requests, also those past the list's cap. */
  blockedCount: number;
}

/**
 * Stops every request of the context except the main frame's navigation to `allowedUrl`, the signed render URL.
 * Other paths on the render origin, the same URL fetched by script, iframes, workers' requests and every other
 * host are aborted, and WebSockets are answered by Playwright without ever reaching a server.
 *
 * Unlike the CSP, this also stops the frame navigating itself to another host (`location = ...`), the one leak
 * the render origin cannot stop. `data:` and `blob:` URLs never reach the network, so
 * Playwright does not route them and they work as the CSP allows.
 */
export async function guardNetwork(
  context: BrowserContext,
  allowedUrl: string,
): Promise<NetworkLog> {
  const allowed = new URL(allowedUrl).href;
  const log: NetworkLog = { blocked: [], blockedCount: 0 };
  const record = (entry: BlockedRequest): void => {
    log.blockedCount += 1;
    if (log.blocked.length < MAX_BLOCKED_RECORDED) log.blocked.push(entry);
  };

  await context.route('**/*', async (route) => {
    const request = route.request();
    let mainFrame = false;
    try {
      mainFrame = request.isNavigationRequest() && request.frame().parentFrame() === null;
    } catch {
      // A request without a frame (a worker's) is never the document.
    }
    if (mainFrame && request.url() === allowed) {
      await route.continue();
      return;
    }
    record({ url: request.url(), type: request.resourceType() });
    // A navigation aborted as `aborted` keeps the current document, so a piece that navigates itself away keeps
    // running and the stills show it. `blockedbyclient` would swap in Chromium's error page, and a 204 keeps the
    // document but leaves Playwright waiting for a navigation that never comes (both tried in Chromium 1.64).
    await route.abort(request.isNavigationRequest() ? 'aborted' : 'blockedbyclient');
  });

  await context.routeWebSocket(/.*/, (ws) => {
    record({ url: ws.url(), type: 'websocket' });
    // Without connectToServer() Playwright never opens the connection; closing tells the page it failed.
    void ws.close({ code: 1008, reason: 'blocked by the capture worker' });
  });

  return log;
}
