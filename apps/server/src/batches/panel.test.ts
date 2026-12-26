import { describe, expect, it } from 'vitest';
import type { LaunchInstance } from '@artscii/shared/batches';
import { defaultSettings, type JudgeMember } from '@artscii/shared/settings';
import { toLaunchInstance } from './directory.ts';
import { fakeHosts } from './fake-runner.ts';
import { resolvePanel } from './panel.ts';

const hosts = fakeHosts();
const instances = (id: string): LaunchInstance[] =>
  hosts[id]!.capabilities.map((c) => toLaunchInstance({ hostId: id, ...c }));
const knownLabels = Object.keys(hosts).flatMap((hostId) =>
  instances(hostId).map((i) => ({ hostId, accountLabel: i.accountLabel })),
);
const panel = defaultSettings()['judge.panel'];

describe('resolvePanel', () => {
  it('resolves the default panel on fake-studio to Claude 1 and Antigravity, with the level as their option', () => {
    const resolved = resolvePanel(panel, {
      judgeHostId: 'fake-studio',
      instances: instances('fake-studio'),
      knownLabels,
    });
    expect(resolved.map((r) => (r.ok ? r.judge : r.message))).toEqual([
      {
        hostId: 'fake-studio',
        accountLabel: 'Claude 1',
        providerInstanceId: 'claudeAgent_claude_5',
        harness: 'claudeAgent',
        model: 'claude-opus-5-5',
        family: 'claude',
        options: { effort: 'high' },
      },
      {
        hostId: 'fake-studio',
        accountLabel: 'Antigravity',
        providerInstanceId: 'antigravity',
        harness: 'antigravity',
        model: 'gemini-4-neon',
        family: 'gemini',
        options: { thought_level: 'high' },
      },
    ]);
  });

  it('falls back to the next listed account, and names member and host when none is on the host', () => {
    const resolved = resolvePanel(panel, {
      judgeHostId: 'fake-notebook',
      instances: instances('fake-notebook'),
      knownLabels,
    });
    expect(resolved[0]!.ok).toBe(false);
    const message = resolved[0]!.ok ? '' : resolved[0]!.message;
    expect(message).toContain('Panel member claude-opus-5-5 (claude)');
    expect(message).toContain('on host fake-notebook');
    expect(message).toContain('"Claude 1" is not on fake-notebook (it is on fake-studio)');
    expect(message).toContain('"Claude 2" is not on fake-notebook (it is on fake-studio)');
    expect(message).toContain(
      'Accounts on fake-notebook: Claude 4, Claude 3, Antigravity, DeepSeek',
    );
    expect(resolved[1]!.ok).toBe(true);
  });

  it('refuses an account label no host knows, and says so instead of blaming the host', () => {
    const member: JudgeMember = {
      family: 'claude',
      model: 'claude-opus-5-5',
      level: 'high',
      accounts: ['CX'],
    };
    const [r] = resolvePanel([member], {
      judgeHostId: 'fake-studio',
      instances: instances('fake-studio'),
      knownLabels,
    });
    expect(r!.ok).toBe(false);
    expect(r!.ok ? '' : r!.message).toContain('"CX" is on no host ArtSCII has a runner for');

    // With the account check, its refusal comes first and names what to fix.
    const [checked] = resolvePanel([member], {
      judgeHostId: 'fake-studio',
      instances: instances('fake-studio'),
      knownLabels,
      checkLabel: (label) => (label === 'CX' ? `No account is labelled "${label}".` : null),
    });
    expect(checked!.ok ? '' : checked!.message).toContain(
      'cannot be resolved on host fake-studio: No account is labelled "CX". Accounts on fake-studio',
    );
  });

  it('refuses a level the instance does not offer, a wrong family and a refused slug', () => {
    const base = { family: 'claude' as const, model: 'claude-opus-5-5', accounts: ['Claude 1'] };
    const ctx = { judgeHostId: 'fake-studio', instances: instances('fake-studio'), knownLabels };
    const [level] = resolvePanel([{ ...base, level: 'ultra' }], ctx);
    expect(level!.ok ? '' : level!.message).toContain(
      'Claude 1 has no reasoning level "ultra" (it offers effort: low, medium, high, max)',
    );
    const [family] = resolvePanel(
      [{ family: 'gemini', model: 'claude-opus-5-5', level: 'high', accounts: ['Antigravity'] }],
      ctx,
    );
    expect(family!.ok ? '' : family!.message).toContain('is claude, not gemini');
    const [refused] = resolvePanel(
      [{ family: 'claude', model: 'claude-opus-5-5', level: 'high', accounts: ['DeepSeek'] }],
      ctx,
    );
    expect(refused!.ok ? '' : refused!.message).toContain('DeepSeek refuses claude-opus-5-5');
  });

  it('refuses every member when no judge host is chosen or the host has no runner', () => {
    const none = resolvePanel(panel, { judgeHostId: null, instances: null, knownLabels });
    expect(none.every((r) => !r.ok && r.message.includes('no host for judges is chosen'))).toBe(
      true,
    );
    const unknown = resolvePanel(panel, { judgeHostId: 'attic', instances: null, knownLabels });
    expect(unknown.every((r) => !r.ok && r.message.includes('ArtSCII has no runner there'))).toBe(
      true,
    );
  });
});
