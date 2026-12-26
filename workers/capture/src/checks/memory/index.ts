// `memory`: JS heap growth over the memory window, each end read through the DevTools protocol
// after a forced garbage collection, so it is what the piece keeps, not what it has not freed yet. The page
// cannot reach these numbers.
import { MEMORY_WARN_ABOVE_MB } from '@artscii/shared/checks';
import { isMissing, outcome, round, type RuntimeCheck } from '../evidence.ts';

export const memory: RuntimeCheck = (e) => {
  if (isMissing(e.memory)) return outcome('memory', 'warn', null, { missing: e.memory.missing });
  const growthMb = (e.memory.endBytes - e.memory.startBytes) / 1e6;
  return outcome('memory', growthMb > MEMORY_WARN_ABOVE_MB ? 'warn' : 'pass', round(growthMb, 2), {
    startBytes: e.memory.startBytes,
    endBytes: e.memory.endBytes,
    fromMs: e.memory.startAtMs,
    toMs: e.memory.endAtMs,
    threshold: MEMORY_WARN_ABOVE_MB,
  });
};
