import { describe, expect, it } from 'vitest';
import { captureBrowserArgs } from './harness/browser.ts';
import { loadWorkerConfig } from './config.ts';
import { backoffMs, onRenderOrigin } from './worker.ts';

describe('capture worker config', () => {
  it('follows the server .env by default', () => {
    const config = loadWorkerConfig({ PORT: '9100', RENDER_PORT: '9101' });
    expect(config.serverUrl).toBe('http://127.0.0.1:9100');
    expect(config.renderOrigin).toBe('http://127.0.0.1:9101');
    expect(config.workerId).toMatch(/^capture-[A-Za-z0-9._:-]+$/);
  });

  it('prefers its own keys, then RENDER_ORIGIN', () => {
    expect(loadWorkerConfig({ RENDER_ORIGIN: 'https://render.example:8443/' }).renderOrigin).toBe(
      'https://render.example:8443',
    );
    const config = loadWorkerConfig({
      RENDER_ORIGIN: 'https://render.example',
      ARTSCII_CAPTURE_RENDER_ORIGIN: 'http://artscii-render:8788',
      ARTSCII_CAPTURE_SERVER: 'http://artscii:8787',
      ARTSCII_CAPTURE_WORKER_ID: 'capture-1',
    });
    expect(config).toMatchObject({
      renderOrigin: 'http://artscii-render:8788',
      serverUrl: 'http://artscii:8787',
      workerId: 'capture-1',
    });
  });

  it('refuses values that would not work', () => {
    expect(() => loadWorkerConfig({ ARTSCII_CAPTURE_SERVER: 'file:///etc' })).toThrow(/http/);
    expect(() => loadWorkerConfig({ ARTSCII_CAPTURE_POLL_MS: '5' })).toThrow(/POLL/);
    expect(() => loadWorkerConfig({ ARTSCII_CAPTURE_WORKER_ID: 'a b' })).toThrow(/WORKER_ID/);
    expect(() => loadWorkerConfig({ ARTSCII_CAPTURE_TOKEN: 'secret' })).toThrow(/not a token/);
  });

  it('keeps export frames on disk under the repo unless told otherwise', () => {
    expect(loadWorkerConfig({}).tmpDir).toMatch(/[\\/]\.cache[\\/]capture-worker$/);
    expect(loadWorkerConfig({ ARTSCII_CAPTURE_TMP_DIR: '/srv/capture-tmp' }).tmpDir).toMatch(
      /capture-tmp$/,
    );
  });

  it('takes a capture token, or none on a loopback server', () => {
    expect(loadWorkerConfig({}).token).toBeNull();
    const token = `artscii_${'0'.repeat(26)}_${'a'.repeat(43)}`;
    expect(loadWorkerConfig({ ARTSCII_CAPTURE_TOKEN: token }).token).toBe(token);
  });

  it("keeps Chromium on Playwright's no-sandbox default unless the sandbox is asked for", () => {
    expect(loadWorkerConfig({}).chromiumSandbox).toBe(false);
    expect(loadWorkerConfig({ ARTSCII_CAPTURE_CHROMIUM_SANDBOX: 'on' }).chromiumSandbox).toBe(true);
    expect(loadWorkerConfig({ ARTSCII_CAPTURE_CHROMIUM_SANDBOX: 'off' }).chromiumSandbox).toBe(
      false,
    );
    // A typo must not quietly pick one: a sandbox the operator thinks is on would be worse than a refusal.
    expect(() => loadWorkerConfig({ ARTSCII_CAPTURE_CHROMIUM_SANDBOX: 'true' })).toThrow(
      /on or off/,
    );
  });

  it('writes its health file next to the export frames', () => {
    expect(loadWorkerConfig({ ARTSCII_CAPTURE_TMP_DIR: '/work' }).healthFile).toMatch(
      /[\\/]work[\\/]worker-health\.json$/,
    );
  });
});

describe('render origin', () => {
  it('keeps the signed path and query and swaps only the origin', () => {
    expect(
      onRenderOrigin('https://render.tail.ts.net/o/abc/?exp=1&sig=s', 'http://artscii-render:8788'),
    ).toBe('http://artscii-render:8788/o/abc/?exp=1&sig=s');
  });

  it('lets the browser resolve only the render host', () => {
    expect(captureBrowserArgs('http://artscii-render:8788')[0]).toBe(
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE artscii-render',
    );
    expect(captureBrowserArgs('http://[::1]:8788')[0]).toMatch(/EXCLUDE ::1$/);
  });
});

describe('backoff', () => {
  it('retries quickly at first and settles at 30 s', () => {
    expect([1, 2, 3, 6, 7, 50].map(backoffMs)).toEqual([1000, 2000, 4000, 30_000, 30_000, 30_000]);
  });
});
