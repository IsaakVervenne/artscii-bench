import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHROMIUM_MISSING_HINT,
  CHROMIUM_SANDBOX_HINT,
  launchCaptureBrowser,
  launchErrorHint,
} from './browser.ts';

// No browser starts in this file: Playwright's launch is a stub that throws the error under test.
const launch = vi.hoisted(() => vi.fn());
vi.mock('playwright-core', () => ({ chromium: { launch } }));

// The texts below are what playwright-core 1.64.0 throws from `chromium.launch` (lib/coreBundle.js): the registry's
// missing-executable error and the "Failed to launch the browser process" error with the browser's own log lines.
const missingExecutable = new Error(
  "browserType.launch: Executable doesn't exist at /home/capture/.cache/ms-playwright/chromium_headless_shell-1200/chrome-linux/headless_shell\n" +
    '╔═════════════════════════════════════════════════════════════════════════╗\n' +
    '║ Looks like Playwright was just installed or updated.                    ║\n' +
    '║ Please run the following command to download new browsers:              ║\n' +
    '║                                                                         ║\n' +
    '║     npx playwright install                                              ║\n' +
    '╚═════════════════════════════════════════════════════════════════════════╝',
);
const missingExecutablePath = new Error(
  "browserType.launch: Failed to launch chromium because executable doesn't exist at /opt/chromium/chrome",
);
// The capture container with `cap_drop: ALL` and the sandbox on. No line says "sandbox".
const zygote = new Error(
  'browserType.launch: Failed to launch the browser process.\n' +
    'Browser logs:\n' +
    '[pid=7][err] Check failed: sys_chroot("/proc/self/fdinfo/") == 0\n' +
    '[pid=7][err] FATAL:content/browser/zygote_host/zygote_host_impl_linux.cc:251] Zygote process exited prematurely with exit code -1',
);
// Playwright rewrites a log with "No usable sandbox!" to this text.
const noUsableSandbox = new Error(
  'browserType.launch: Failed to launch the browser process.\n' +
    'Browser logs:\n' +
    'Chromium sandboxing failed!\n' +
    '================================\n' +
    'To avoid the sandboxing issue, do either of the following:\n' +
    '  - (preferred): Configure your environment to support sandboxing\n' +
    "  - (alternative): Launch Chromium without sandbox using 'chromiumSandbox: false' option\n" +
    '================================',
);
const libraries = new Error(
  'browserType.launch: Failed to launch the browser process.\n' +
    'Browser logs:\n' +
    '[pid=9][err] headless_shell: error while loading shared libraries: libnss3.so: cannot open shared object file',
);

describe('launchErrorHint', () => {
  it('says Chromium is missing only when Playwright says the executable does not exist', () => {
    expect(launchErrorHint(missingExecutable, false)).toBe(CHROMIUM_MISSING_HINT);
    expect(launchErrorHint(missingExecutable, true)).toBe(CHROMIUM_MISSING_HINT);
    expect(launchErrorHint(missingExecutablePath, true)).toBe(CHROMIUM_MISSING_HINT);
  });

  it('gives the sandbox hint for a zygote failure that never says "sandbox"', () => {
    expect(launchErrorHint(zygote, true)).toBe(CHROMIUM_SANDBOX_HINT);
  });

  it('gives the sandbox hint for any other failure while the sandbox is on', () => {
    expect(launchErrorHint(noUsableSandbox, true)).toBe(CHROMIUM_SANDBOX_HINT);
    expect(launchErrorHint(libraries, true)).toBe(CHROMIUM_SANDBOX_HINT);
    expect(launchErrorHint('something else', true)).toBe(CHROMIUM_SANDBOX_HINT);
  });

  it('with the sandbox off, names the first error line and never says missing', () => {
    const hint = launchErrorHint(zygote, false);
    expect(hint).not.toBe(CHROMIUM_MISSING_HINT);
    expect(hint).not.toMatch(/missing|install/i);
    expect(hint).toContain('browserType.launch: Failed to launch the browser process.');
    expect(hint).not.toContain('Browser logs');
    expect(launchErrorHint(libraries, false)).toContain('Failed to launch the browser process.');
    expect(launchErrorHint(new Error(''), false)).toContain('no error message');
  });
});

describe('launchCaptureBrowser', () => {
  it('puts the hint above the raw launch error', async () => {
    launch.mockRejectedValueOnce(zygote);
    const launched = launchCaptureBrowser('http://127.0.0.1:8788', { sandbox: true });
    await expect(launched).rejects.toThrow(`${CHROMIUM_SANDBOX_HINT}\n${String(zygote)}`);
    await expect(launched).rejects.toHaveProperty('cause', zygote);
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ chromiumSandbox: true }));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('hands Chromium an allowlisted environment without the capture token', async () => {
    vi.stubEnv('ARTSCII_CAPTURE_TOKEN', 'capture-secret');
    vi.stubEnv('RENDER_URL_KEY', 'render-key');
    vi.stubEnv('LANG', 'en_US.UTF-8');
    launch.mockResolvedValueOnce({});
    await launchCaptureBrowser('http://127.0.0.1:8788');
    const options = launch.mock.lastCall?.[0] as { env?: Record<string, string> };
    // Without `env` Playwright would pass all of process.env.
    expect(options.env).toBeDefined();
    expect(options.env).not.toHaveProperty('ARTSCII_CAPTURE_TOKEN');
    expect(options.env).not.toHaveProperty('RENDER_URL_KEY');
    expect(Object.values(options.env ?? {})).not.toContain('capture-secret');
    expect(options.env).toHaveProperty('LANG', 'en_US.UTF-8');
    if (process.env.PATH !== undefined)
      expect(options.env).toHaveProperty('PATH', process.env.PATH);
    // The flags and the sandbox setting stay as they were.
    expect(options).toMatchObject({
      headless: true,
      chromiumSandbox: false,
      args: [
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      ],
    });
  });
});
