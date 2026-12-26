import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Browser } from 'playwright-core';
import { afterEach, describe, expect, it } from 'vitest';
import type { CaptureClient } from './client.ts';
import { judgeHealth, readHealth, staleAfterMs, writeHealth } from './health.ts';
import { createCaptureWorker } from './worker.ts';

const NOW = Date.parse('2026-12-02T12:00:00Z');
const report = (ageMs: number, ok = true, problem?: string) =>
  JSON.stringify({
    at: new Date(NOW - ageMs).toISOString(),
    ok,
    ...(problem ? { problem } : {}),
  });

describe('judgeHealth', () => {
  const stale = staleAfterMs(3000);

  it('is healthy after a recent good turn', () => {
    expect(judgeHealth(report(5000), NOW, stale)).toMatchObject({ healthy: true });
  });

  it('is unhealthy before the first turn, after a failed turn, and when the loop stopped reporting', () => {
    expect(judgeHealth(null, NOW, stale).healthy).toBe(false);
    expect(judgeHealth('{', NOW, stale).healthy).toBe(false);
    expect(judgeHealth('{"ok":true}', NOW, stale).healthy).toBe(false);
    const failed = judgeHealth(report(1000, false, 'Chromium could not start'), NOW, stale);
    expect(failed).toEqual({
      healthy: false,
      reason: 'the last turn failed: Chromium could not start',
    });
    expect(judgeHealth(report(stale + 1000), NOW, stale).healthy).toBe(false);
  });

  it('waits longer than a job heartbeat and the longest backoff', () => {
    expect(staleAfterMs(3000)).toBe(120_000);
    expect(staleAfterMs(60_000)).toBe(240_000);
  });
});

describe('the health file', () => {
  let dir = '';
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('is written whole and read back, creating its folder', () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'artscii-health-'));
    const file = path.join(dir, 'nested', 'worker-health.json');
    expect(readHealth(file)).toBeNull();
    writeHealth(file, { at: new Date(NOW).toISOString(), ok: true });
    expect(judgeHealth(readHealth(file), NOW, 120_000).healthy).toBe(true);
  });
});

describe('the claim loop reports its health', () => {
  const fakeBrowser = {
    isConnected: () => true,
    on: () => undefined,
    close: async () => undefined,
  } as unknown as Browser;
  const log = { info: () => undefined, warn: () => undefined };

  function worker(claim: CaptureClient['claim'], reports: [boolean, string?][]) {
    const client = { claim } as unknown as CaptureClient;
    return createCaptureWorker({
      client,
      workerId: 'w1',
      renderOrigin: 'http://127.0.0.1:8788',
      pollMs: 60_000,
      log,
      launch: async () => fakeBrowser,
      onHealth: (ok, problem) => reports.push(problem === undefined ? [ok] : [ok, problem]),
    });
  }

  async function firstReport(reports: [boolean, string?][]): Promise<void> {
    for (let i = 0; i < 100 && reports.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  it('says ok after a turn that reached the API', async () => {
    const reports: [boolean, string?][] = [];
    const w = worker(async () => null, reports);
    w.start();
    await firstReport(reports);
    await w.stop();
    expect(reports[0]).toEqual([true]);
  });

  it('says why when a turn fails', async () => {
    const reports: [boolean, string?][] = [];
    const w = worker(async () => {
      throw new Error('the server did not answer');
    }, reports);
    w.start();
    await firstReport(reports);
    await w.stop();
    expect(reports[0]).toEqual([false, 'the server did not answer']);
  });
});
