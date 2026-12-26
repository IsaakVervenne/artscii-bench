import { chromium, type Browser } from 'playwright-core';
import { childEnv } from '../child-env.ts';

/**
 * Chromium flags that hold even if a request slips past the request guard (guard.ts):
 *
 * - `--host-resolver-rules` resolves no host name except the render origin's, so a DNS prefetch or a lookup
 *   from a code path Playwright does not route goes nowhere. This also closes the DNS prefetch leak that CSP
 *   cannot stop.
 * - `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` keeps WebRTC off UDP. There is no proxy, so it
 *   has no route at all; the render shim removes RTCPeerConnection, but a fresh realm can bring it back.
 *
 * In Docker the worker's container has no internet route either. In local development these
 * flags and the guard are all there is.
 */
export function captureBrowserArgs(renderOrigin: string): string[] {
  const host = new URL(renderOrigin).hostname.replace(/^\[|\]$/g, '');
  return [
    `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ${host}`,
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  ];
}

export const CHROMIUM_MISSING_HINT =
  'Playwright Chromium is missing. Run `npx playwright-core install chromium-headless-shell` once on this ' +
  'machine, then start the capture worker again.';

export const CHROMIUM_SANDBOX_HINT =
  'Chromium could not start its own sandbox. In Docker, run the capture container with the seccomp profile ' +
  'deploy/docker/chromium-seccomp.json (ADR 0020). Where that cannot work, set ARTSCII_CAPTURE_CHROMIUM_SANDBOX=off; ' +
  'the container is then the only boundary around the outputs.';

/**
 * Which hint a failed launch gets. Only Playwright's own "Executable doesn't exist at <path>" means Chromium
 * is missing; that text is from playwright-core's registry, and "Failed to launch chromium because executable doesn't
 * exist" is its form for an explicit executablePath. With the sandbox on, every other failure is taken as the sandbox:
 * a sandbox that fails in the zygote (`sys_chroot(...) == 0`, "Zygote process exited prematurely") never says the
 * word, so matching on "sandbox" sent it to the "missing" hint. With the sandbox off, the cause is unknown, so the
 * hint names the first line of the error and nothing more.
 */
export function launchErrorHint(error: unknown, sandbox: boolean): string {
  const text = error instanceof Error ? error.message : String(error);
  if (/executable doesn't exist/i.test(text)) return CHROMIUM_MISSING_HINT;
  if (sandbox) return CHROMIUM_SANDBOX_HINT;
  const firstLine = text.split('\n').find((line) => line.trim() !== '') ?? 'no error message';
  return `Chromium did not start: ${firstLine.trim()}. The full error follows; fix it, then start the capture worker again.`;
}

export interface CaptureBrowserOptions {
  /**
   * Chromium's own sandbox (namespaces and seccomp-bpf around every renderer). Playwright turns it off unless asked
   * (`--no-sandbox`), and local development keeps that; the capture image turns it on (ADR 0020). The flags
   * above hold either way.
   */
  sandbox?: boolean;
}

/**
 * One browser per worker, reused across jobs; every job gets a fresh context (harness/session.ts). Chromium gets the
 * allowlisted environment of child-env.ts, not the worker's: without `env`, Playwright hands it all of
 * `process.env`, the capture token included.
 */
export async function launchCaptureBrowser(
  renderOrigin: string,
  options: CaptureBrowserOptions = {},
): Promise<Browser> {
  const sandbox = options.sandbox ?? false;
  try {
    return await chromium.launch({
      headless: true,
      chromiumSandbox: sandbox,
      args: captureBrowserArgs(renderOrigin),
      env: childEnv(),
    });
  } catch (error) {
    throw new Error(`${launchErrorHint(error, sandbox)}\n${String(error)}`, { cause: error });
  }
}
