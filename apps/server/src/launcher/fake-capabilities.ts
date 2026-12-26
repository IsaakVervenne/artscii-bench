// Canned host data for the FakeAdapter, shaped after what real T3 caches hold,
// so the launch dialog and run board can be built without spending limits. Every id, key and number here is
// made up. The same instance id deliberately means different things on different hosts: `claudeAgent` is a Claude
// subscription on notebook and studio, and DeepSeek through a custom endpoint on rack. Labels are the account
// labels the user uses (Claude 4, Claude 3, Claude 1, Claude 2), the names the judge panel settings refer to.
import type { AccountLimit, HostHealth, TargetCapability } from '@artscii/shared/launcher';

export const FAKE_T3_VERSION = 'v0.1.13-nightly.20261125.5258';

export interface FakeHost {
  health: Omit<HostHealth, 'hostId' | 'checkedAt'>;
  capabilities: Omit<TargetCapability, 'hostId'>[];
  limits: Omit<AccountLimit, 'hostId'>[];
}

const CLAUDE_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];
const EFFORT = { id: 'effort', values: ['low', 'medium', 'high', 'max'], default: 'high' };
const THOUGHT_LEVEL = { id: 'thought_level', values: ['low', 'medium', 'high'], default: 'medium' };

function claudeSubscription(
  providerInstanceId: string,
  accountKey: string,
  label: string,
): FakeHost['capabilities'][number] {
  return {
    providerInstanceId,
    harness: 'claudeAgent',
    authKind: 'subscription',
    accountKey,
    label,
    models: CLAUDE_MODELS.map((slug) => ({
      slug,
      family: 'claude',
      isDefault: slug === 'claude-opus-5-5',
    })),
    refusedModels: [],
    options: [EFFORT],
  };
}

function antigravity(accountKey: string): FakeHost['capabilities'][number] {
  return {
    providerInstanceId: 'antigravity',
    harness: 'antigravity',
    authKind: 'subscription',
    accountKey,
    label: 'Antigravity',
    // Antigravity serves several families; the family comes from each slug.
    models: [
      { slug: 'gemini-4-neon', family: 'gemini', isDefault: true },
      { slug: 'claude-opus-5-5', family: 'claude', isDefault: false },
      { slug: 'claude-sonnet-5-5', family: 'claude', isDefault: false },
      { slug: 'gpt-oss-120b-medium', family: 'gpt-oss', isDefault: false },
    ],
    refusedModels: [],
    options: [THOUGHT_LEVEL],
  };
}

function deepseekEndpoint(providerInstanceId: string): FakeHost['capabilities'][number] {
  return {
    providerInstanceId,
    harness: 'claudeAgent',
    authKind: 'custom-endpoint',
    accountKey: 'fake-acct-deepseek',
    label: 'DeepSeek',
    models: [{ slug: 'deepseek-flash', family: 'deepseek', isDefault: true }],
    // The endpoint lists Claude slugs and echoes Claude names back, so they are not Claude.
    refusedModels: CLAUDE_MODELS.map((slug) => ({
      slug,
      reason: 'a Claude slug on a custom endpoint; the endpoint does not serve Claude',
    })),
    options: [EFFORT],
  };
}

const window = (usedPercent: number, resetsAt: string) => ({ usedPercent, resetsAt });

export const FAKE_HOSTS: Record<string, FakeHost> = {
  notebook: {
    health: { ok: true, t3Version: FAKE_T3_VERSION, problem: null },
    capabilities: [
      claudeSubscription('claudeAgent', 'fake-acct-4', 'Claude 4'),
      claudeSubscription('claudeAgent_claude_2', 'fake-acct-3', 'Claude 3'),
      antigravity('fake-acct-ag'),
      deepseekEndpoint('claudeAgent_deepseek'),
    ],
    limits: [
      {
        accountKey: 'fake-acct-4',
        providerInstanceIds: ['claudeAgent'],
        checkedAt: '2026-11-26T09:58:00.000Z',
        fiveHour: window(42, '2026-11-26T13:00:00.000Z'),
        week: window(71, '2026-11-30T08:00:00.000Z'),
        unavailable: null,
      },
      {
        accountKey: 'fake-acct-3',
        providerInstanceIds: ['claudeAgent_claude_2'],
        checkedAt: '2026-11-26T09:58:00.000Z',
        fiveHour: window(93, '2026-11-26T11:30:00.000Z'),
        week: window(55, '2026-12-01T08:00:00.000Z'),
        unavailable: null,
      },
      {
        accountKey: 'fake-acct-ag',
        providerInstanceIds: ['antigravity'],
        checkedAt: null,
        fiveHour: null,
        week: null,
        unavailable: 'no usageLimits in the cache',
      },
      {
        accountKey: 'fake-acct-deepseek',
        providerInstanceIds: ['claudeAgent_deepseek'],
        checkedAt: '2026-11-26T09:58:00.000Z',
        fiveHour: null,
        week: null,
        unavailable: 'unsupported',
      },
    ],
  },
  studio: {
    health: { ok: true, t3Version: FAKE_T3_VERSION, problem: null },
    capabilities: [
      // The same Claude 4 account as on notebook, under the same instance id here; the account key ties them.
      claudeSubscription('claudeAgent', 'fake-acct-4', 'Claude 4'),
      claudeSubscription('claudeAgent_claude_5', 'fake-acct-1', 'Claude 1'),
      claudeSubscription('claudeAgent_claude_3', 'fake-acct-2', 'Claude 2'),
      antigravity('fake-acct-ag'),
      deepseekEndpoint('claudeAgent_deepseek'),
    ],
    limits: [
      {
        accountKey: 'fake-acct-4',
        providerInstanceIds: ['claudeAgent'],
        checkedAt: '2026-11-26T09:57:00.000Z',
        fiveHour: window(42, '2026-11-26T13:00:00.000Z'),
        week: window(71, '2026-11-30T08:00:00.000Z'),
        unavailable: null,
      },
      {
        accountKey: 'fake-acct-1',
        providerInstanceIds: ['claudeAgent_claude_5'],
        checkedAt: '2026-11-26T09:57:00.000Z',
        fiveHour: window(8, '2026-11-26T14:10:00.000Z'),
        week: window(30, '2026-12-02T08:00:00.000Z'),
        unavailable: null,
      },
      {
        // Older than 15 minutes, so the limit gate would read it as STALE.
        accountKey: 'fake-acct-2',
        providerInstanceIds: ['claudeAgent_claude_3'],
        checkedAt: '2026-11-26T09:20:00.000Z',
        fiveHour: window(61, '2026-11-26T12:00:00.000Z'),
        week: window(91, '2026-11-28T08:00:00.000Z'),
        unavailable: null,
      },
    ],
  },
  rack: {
    // Often switched off; its last capability report is still known.
    health: {
      ok: false,
      t3Version: null,
      problem: 'T3 did not answer within 10 s. Start T3 on rack, or pick another host.',
    },
    capabilities: [
      // Here `claudeAgent` is DeepSeek, not Claude: instance ids are per host.
      deepseekEndpoint('claudeAgent'),
      claudeSubscription('claudeAgent_claude_2', 'fake-acct-3', 'Claude 3'),
    ],
    limits: [
      {
        // The same DeepSeek account as on notebook, under another instance id; the account key ties them.
        accountKey: 'fake-acct-deepseek',
        providerInstanceIds: ['claudeAgent'],
        checkedAt: '2026-11-26T08:40:00.000Z',
        fiveHour: null,
        week: null,
        unavailable: 'unsupported',
      },
      {
        accountKey: 'fake-acct-3',
        providerInstanceIds: ['claudeAgent_claude_2'],
        checkedAt: '2026-11-26T08:40:00.000Z',
        fiveHour: window(93, '2026-11-26T11:30:00.000Z'),
        week: window(55, '2026-12-01T08:00:00.000Z'),
        unavailable: null,
      },
    ],
  },
};

/** A small self-contained piece: a tulip of coloured characters that sways. No network, no external files. */
export const FAKE_OUTPUT_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Fake tulip</title>
<style>
  html, body { margin: 0; height: 100%; background: #0b0b12; display: grid; place-items: center; }
  pre { font: 18px/1.1 monospace; margin: 0; }
</style>
</head>
<body>
<pre id="art"></pre>
<script>
  const rows = ['  .-.-.  ', ' ( @@@ ) ', '  \\\\@@@/  ', '   \\\\|/   ', '    |    ', '   \\\\|    ', '    |/   ', '    |    '];
  const colours = ['#ff5f8f', '#ff5f8f', '#ff7fa8', '#7bd88f', '#7bd88f', '#5fbf6f', '#5fbf6f', '#4a9f5a'];
  const art = document.getElementById('art');
  function frame(t) {
    art.innerHTML = rows
      .map((row, i) => {
        const shift = Math.round(Math.sin(t / 600 + i / 3) * (rows.length - i) / 4);
        const pad = ' '.repeat(Math.max(0, 2 + shift));
        return '<span style="color:' + colours[i] + '">' + pad + row + '</span>';
      })
      .join('\\n');
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
</script>
</body>
</html>
`;
