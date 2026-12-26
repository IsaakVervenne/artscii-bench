import { describe, expect, it } from 'vitest';
// Imported through the package's wildcard export on purpose: this test fails if the subpath stops resolving.
import { HEALTH_PATH, HEALTHY, isHealth } from '@artscii/shared/health';

describe('@artscii/shared/health', () => {
  it('resolves through the wildcard subpath export', () => {
    expect(HEALTH_PATH).toBe('/api/health');
  });

  it('accepts the healthy body and rejects anything else', () => {
    expect(isHealth(HEALTHY)).toBe(true);
    expect(isHealth({ status: 'down', service: 'artscii-server' })).toBe(false);
    expect(isHealth(null)).toBe(false);
    expect(isHealth('ok')).toBe(false);
  });
});
