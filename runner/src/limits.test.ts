import { describe, expect, it } from 'vitest';
import type { AccountLimit } from '@artscii/shared/launcher';
import { LIMIT_FIELDS } from './caches/capabilities.ts';
import { createLimitReporter, limitFields } from './limits.ts';

const reading: AccountLimit = {
  hostId: 'notebook',
  accountKey: 'k',
  providerInstanceIds: ['claudeAgent'],
  checkedAt: '2026-11-27T10:00:00.000Z',
  fiveHour: { usedPercent: 42, resetsAt: '2026-11-27T13:00:00.000Z' },
  week: null,
  unavailable: null,
};

describe('limit reporter', () => {
  it('lets only the whitelisted fields out', () => {
    const leaky = {
      ...reading,
      email: 'someone@example.com',
      fiveHour: { ...reading.fiveHour!, raw: 1 },
    };
    const out = limitFields(leaky as AccountLimit);
    expect(Object.keys(out).sort()).toEqual([...LIMIT_FIELDS].sort());
    expect(JSON.stringify(out)).not.toContain('example.com');
    expect(Object.keys(out.fiveHour!).sort()).toEqual(['resetsAt', 'usedPercent']);
  });

  it('reports every host, and a host whose read fails does not stop the others', async () => {
    const delivered: [string, AccountLimit[]][] = [];
    const warnings: string[] = [];
    const reporter = createLimitReporter({
      hostIds: () => ['broken', 'notebook'],
      read: async (hostId) => {
        if (hostId === 'broken') throw new Error('cache unreadable');
        return [reading];
      },
      deliver: (hostId, limits) => {
        delivered.push([hostId, limits]);
      },
      log: { warn: (_obj, msg) => warnings.push(msg) },
    });
    expect(await reporter.reportNow()).toEqual({ reported: ['notebook'], failed: ['broken'] });
    expect(delivered).toEqual([['notebook', [reading]]]);
    expect(warnings).toHaveLength(1);
  });

  it('reports at once on start and then every interval, until stopped', async () => {
    let reads = 0;
    const reporter = createLimitReporter({
      hostIds: () => ['notebook'],
      read: async () => {
        reads++;
        return [];
      },
      deliver: () => {},
      everyMs: 10,
    });
    reporter.start();
    await new Promise((r) => setTimeout(r, 45));
    reporter.stop();
    const seen = reads;
    expect(seen).toBeGreaterThanOrEqual(3);
    await new Promise((r) => setTimeout(r, 30));
    expect(reads).toBe(seen);
  });
});
