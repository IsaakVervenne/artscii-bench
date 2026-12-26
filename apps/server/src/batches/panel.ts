// Resolves judge panel members to targets on the judge host (ADR 0009). A member names a model,
// a family, a reasoning level and account labels in order of preference, never a provider instance id: instance
// ids mean different accounts on different T3 servers. The first listed account that is on the judge host and
// offers the model wins.
import {
  matchEffort,
  offeredEffortsText,
  type LaunchInstance,
  type PanelResolution,
} from '@artscii/shared/batches';
import type { JudgeMember } from '@artscii/shared/settings';
import { notUsedText } from '../accounts/store.ts';

const sameLabel = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export function memberName(member: Pick<JudgeMember, 'model' | 'family'>): string {
  return `${member.model} (${member.family})`;
}

export interface PanelContext {
  judgeHostId: string | null;
  /** The judge host's instances; null when the host has no launcher or its capabilities are unknown. */
  instances: LaunchInstance[] | null;
  /** Every account label on every registered host, to tell a typo from an account that lives elsewhere. */
  knownLabels: { hostId: string; accountLabel: string }[];
  /**
   * Why a label names no account the user named (unknown, spelled differently, a placeholder), or null when it
   * does. The launch passes `accountForLabel`.
   */
  checkLabel?: (label: string) => string | null;
}

/** Why one listed account cannot serve the member on this host, or the options it serves it with. */
function tryAccount(
  member: JudgeMember,
  label: string,
  hostId: string,
  instances: LaunchInstance[],
  knownLabels: PanelContext['knownLabels'],
  checkLabel: PanelContext['checkLabel'],
):
  | { ok: true; instance: LaunchInstance; options: Record<string, string> }
  | { ok: false; why: string } {
  const refused = checkLabel?.(label);
  if (refused) return { ok: false, why: refused.replace(/\.$/, '') };
  const onHost = instances.filter((i) => sameLabel(i.accountLabel, label));
  if (onHost.length === 0) {
    const elsewhere = [
      ...new Set(knownLabels.filter((k) => sameLabel(k.accountLabel, label)).map((k) => k.hostId)),
    ];
    return {
      ok: false,
      why:
        elsewhere.length > 0
          ? `"${label}" is not on ${hostId} (it is on ${elsewhere.join(', ')})`
          : `"${label}" is on no host ArtSCII has a runner for`,
    };
  }
  // An account marked "not used" judges nothing; the member's next listed account gets its turn.
  const usable = onHost.filter((i) => i.accountUsable);
  if (usable.length === 0) return { ok: false, why: notUsedText(onHost[0]!.accountLabel) };
  for (const instance of usable) {
    const refused = instance.refusedModels.find((m) => m.slug === member.model);
    const model = instance.models.find((m) => m.slug === member.model);
    if (!model) {
      if (refused) return { ok: false, why: `${label} refuses ${member.model}: ${refused.reason}` };
      continue;
    }
    if (model.family !== member.family) {
      return {
        ok: false,
        why: `${member.model} on ${label} is ${model.family}, not ${member.family}`,
      };
    }
    // The same mapping a launch target's effort goes through. An instance that takes no effort at all
    // serves the member with its default options, as it always has.
    const match = matchEffort(instance.options, member.level);
    if (match.ok) return { ok: true, instance, options: match.options };
    if (match.reason === 'none') return { ok: true, instance, options: {} };
    return {
      ok: false,
      why: `${label} has no reasoning level "${member.level}" (it offers ${offeredEffortsText(instance.options)})`,
    };
  }
  return { ok: false, why: `${label} on ${hostId} does not offer ${member.model}` };
}

export function resolvePanel(
  panel: readonly JudgeMember[],
  context: PanelContext,
): PanelResolution[] {
  const { judgeHostId, instances, knownLabels, checkLabel } = context;
  return panel.map((member): PanelResolution => {
    const name = memberName(member);
    if (judgeHostId === null) {
      return {
        member,
        ok: false,
        message: `Panel member ${name} cannot be resolved: no host for judges is chosen. Pick one under "Host for judges".`,
      };
    }
    if (instances === null) {
      return {
        member,
        ok: false,
        message: `Panel member ${name} cannot be resolved on host ${judgeHostId}: ArtSCII has no runner there and does not know its accounts. Pick another host for judges.`,
      };
    }
    const reasons: string[] = [];
    for (const label of member.accounts) {
      const tried = tryAccount(member, label, judgeHostId, instances, knownLabels, checkLabel);
      if (tried.ok) {
        return {
          member,
          ok: true,
          judge: {
            hostId: judgeHostId,
            accountLabel: tried.instance.accountLabel,
            providerInstanceId: tried.instance.providerInstanceId,
            harness: tried.instance.harness,
            model: member.model,
            family: member.family,
            options: tried.options,
          },
        };
      }
      reasons.push(tried.why);
    }
    const labels = [...new Set(instances.map((i) => i.accountLabel))].join(', ') || 'none';
    return {
      member,
      ok: false,
      message:
        `Panel member ${name} cannot be resolved on host ${judgeHostId}: ${reasons.join('; ')}. ` +
        `Accounts on ${judgeHostId}: ${labels}. Fix the member's accounts in Settings, or pick another host for judges.`,
    };
  });
}
