// `no-network`: every request beyond the document itself. The harness's guard (harness/guard.ts)
// counts in Node what reached the network stack; behind the render origin's CSP most attempts are refused in the
// page before that, so CSP refusals of a URL count too (checks/collect.ts). The page cannot hide a request from
// the guard or a refusal from the console; it can only add more.
import { clip, outcome, type RuntimeCheck } from '../evidence.ts';

export const noNetwork: RuntimeCheck = (e) => {
  const { blockedCount, blocked, refused } = e.network;
  const count = blockedCount + refused.count;
  return outcome('no-network', count > 0 ? 'fail' : 'pass', count, {
    blocked: blockedCount,
    refusedByCsp: refused.count,
    requests: blocked.slice(0, 20).map((b) => ({ url: clip(b.url, 200), type: b.type })),
    refusals: refused.examples.slice(0, 10).map((r) => clip(r, 200)),
  });
};
