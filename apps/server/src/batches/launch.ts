// Turns a launch request into a batch: settings resolved and stored (ADR 0009), one run per prompt version ×
// target × repeat, each queued as a run job. The preview runs every check the launch runs, so the dialog
// shows the same refusal the launch would give.
import { monotonicFactory } from 'ulid';
import {
  LAUNCH_SETTING_KEYS,
  MAX_BATCH_RUNS,
  effortText,
  launchRequestSchema,
  matchEffort,
  offeredEffortsText,
  type AccountEstimate,
  type BatchLaunchRecord,
  type LaunchCreated,
  type LaunchEstimate,
  type LaunchInstance,
  type LaunchPreview,
  type LaunchProblem,
  type LaunchRequest,
  type LaunchSettings,
  type LaunchWarning,
  type ResolvedJudge,
} from '@artscii/shared/batches';
import { versionLabel } from '@artscii/shared/prompts';
import { FAKE_HOST_PREFIX, MANUAL_HOST_ID, type Family } from '@artscii/shared/runs';
import type { BatchSettingsSnapshot, SettingSource } from '@artscii/shared/settings';
import type { Db } from '../db/database.ts';
import type { JobQueue } from '../jobs/queue.ts';
import type { LimitGate } from '../limits/gate.ts';
import {
  composeFromRow,
  dbFlag,
  findPromptVersion,
  type PromptVersionRow,
} from '../runs/prompt-version.ts';
import { SettingsError, createBatch, resolveBatchSettings } from '../settings/service.ts';
import { AccountError, accountForLabel, notUsedText } from '../accounts/store.ts';
import type { LauncherDirectory } from './directory.ts';
import { resolvePanel } from './panel.ts';

export interface LaunchDeps {
  db: Db;
  queue: JobQueue;
  directory: LauncherDirectory;
  /** The limit gate: the estimate then says per account which turns would wait. */
  limits?: LimitGate;
  now?: () => Date;
}

/** A refused launch, with the preview that says why. */
export class LaunchRefused extends Error {
  readonly statusCode: number;
  readonly preview: LaunchPreview;
  constructor(statusCode: number, preview: LaunchPreview) {
    super(preview.problems.map((p) => p.message).join(' ') || 'The batch was not created.');
    this.name = 'LaunchRefused';
    this.statusCode = statusCode;
    this.preview = preview;
  }
}

interface PlannedTarget {
  providerInstanceId: string;
  model: string;
  family: Family;
  harness: string;
  accountLabel: string;
  /** The `--option` values every run of the target is sent with; `{}` is the provider's default effort. */
  options: Record<string, string>;
  effortFrom: 'target' | 'batch';
}

interface Plan {
  request: LaunchRequest | null;
  preview: LaunchPreview;
  snapshot: BatchSettingsSnapshot | null;
  prompts: PromptVersionRow[];
  targets: PlannedTarget[];
  judges: ResolvedJudge[];
  /** A target or judge was refused because its account is marked "not used": the launch answers 422. */
  notUsed: boolean;
}

const EMPTY_ESTIMATE: LaunchEstimate = {
  prompts: 0,
  targets: 0,
  repeats: 0,
  runs: 0,
  workerTurns: 0,
  judgeRuns: 0,
  perAccount: [],
};

function issuesText(issues: { path: PropertyKey[]; message: string }[]): string {
  return issues.map((i) => `${i.path.map(String).join('.') || 'body'}: ${i.message}`).join('; ');
}

function launchSettings(snapshot: BatchSettingsSnapshot): {
  settings: LaunchSettings;
  sources: Partial<Record<keyof LaunchSettings, SettingSource>>;
} {
  const settings = {} as Record<string, unknown>;
  const sources: Partial<Record<keyof LaunchSettings, SettingSource>> = {};
  for (const key of LAUNCH_SETTING_KEYS) {
    settings[key] = snapshot.settings[key];
    sources[key] = snapshot.sources[key];
  }
  return { settings: settings as LaunchSettings, sources };
}

function estimate(
  prompts: number,
  targets: PlannedTarget[],
  repeats: number,
  runHost: string,
  judges: ResolvedJudge[],
  limits: LimitGate | undefined,
  accountKeyOf: (hostId: string, providerInstanceId: string) => string | null,
): LaunchEstimate {
  const runs = prompts * targets.length * repeats;
  const perAccount = new Map<string, AccountEstimate>();
  const entry = (hostId: string, accountLabel: string) => {
    const key = `${hostId}\u0000${accountLabel}`;
    let found = perAccount.get(key);
    if (!found) {
      found = {
        hostId,
        accountLabel,
        workerTurns: 0,
        judgeRuns: 0,
        limit: null,
        waitingTurns: 0,
        wait: null,
      };
      perAccount.set(key, found);
    }
    return found;
  };
  const gated = limits?.estimate(
    targets.map((t) => ({
      hostId: runHost,
      providerInstanceId: t.providerInstanceId,
      model: t.model,
      accountKey: accountKeyOf(runHost, t.providerInstanceId),
      turns: prompts * repeats,
    })),
  );
  targets.forEach((t, i) => {
    const e = entry(runHost, t.accountLabel);
    e.workerTurns += prompts * repeats;
    const g = gated?.[i];
    if (g) {
      e.limit = g.limit;
      e.waitingTurns += g.waiting;
      e.wait ??= g.wait;
    }
  });
  for (const j of judges) {
    const e = entry(j.hostId, j.accountLabel);
    e.judgeRuns += runs;
    e.limit ??=
      limits?.limitFor(
        j.hostId,
        j.providerInstanceId,
        accountKeyOf(j.hostId, j.providerInstanceId),
      ) ?? null;
  }
  return {
    prompts,
    targets: targets.length,
    repeats,
    runs,
    workerTurns: runs,
    judgeRuns: runs * judges.length,
    perAccount: [...perAccount.values()],
  };
}

function refusedPlan(problems: LaunchProblem[], request: LaunchRequest | null = null): Plan {
  return {
    request,
    preview: {
      ok: false,
      problems,
      warnings: [],
      settings: null,
      sources: {},
      estimate: EMPTY_ESTIMATE,
      panel: [],
    },
    snapshot: null,
    prompts: [],
    targets: [],
    judges: [],
    notUsed: false,
  };
}

async function plan(deps: LaunchDeps, body: unknown): Promise<Plan> {
  const { db, directory } = deps;
  const now = deps.now ?? (() => new Date());

  const parsed = launchRequestSchema.safeParse(body);
  if (!parsed.success) {
    return refusedPlan([
      {
        field: null,
        message: `The launch request does not parse: ${issuesText(parsed.error.issues)}. Reload the page.`,
      },
    ]);
  }
  const request = parsed.data;

  let snapshot: BatchSettingsSnapshot;
  try {
    snapshot = resolveBatchSettings(
      db,
      { presetId: request.presetId, override: request.override },
      now(),
    );
  } catch (err) {
    if (!(err instanceof SettingsError)) throw err;
    const problems =
      err.problems.length > 0
        ? err.problems.map((p) => ({ field: p.key, message: p.message }))
        : [{ field: null, message: err.message }];
    return refusedPlan(problems, request);
  }
  const { settings, sources } = launchSettings(snapshot);
  const problems: LaunchProblem[] = [];
  const warnings: LaunchWarning[] = [];

  // Prompt versions: released, each once.
  const prompts: PromptVersionRow[] = [];
  const seenPrompts = new Set<string>();
  if (request.prompts.length === 0) {
    problems.push({ field: 'prompts', message: 'Pick at least one prompt version.' });
  }
  for (const p of request.prompts) {
    const label = versionLabel(p.slug, p.version);
    if (seenPrompts.has(label)) {
      problems.push({ field: 'prompts', message: `${label} is picked twice. Pick it once.` });
      continue;
    }
    seenPrompts.add(label);
    const row = findPromptVersion(db, p.slug, p.version);
    if (row) prompts.push(row);
    else {
      problems.push({
        field: 'prompts',
        message: `There is no released prompt version ${label}. Reload the page to see the released ones.`,
      });
    }
  }

  // Every registered host's instances, for target checks and for telling a mistyped account label from one that
  // lives on another host.
  const reports = new Map(
    await Promise.all(
      directory.hostIds().map(async (id) => [id, await directory.report(id)] as const),
    ),
  );
  const instancesOf = (hostId: string): LaunchInstance[] | null => {
    const r = reports.get(hostId);
    return r ? r.instances : null;
  };
  const knownLabels = [...reports].flatMap(([hostId, r]) =>
    r.instances.map((i) => ({ hostId, accountLabel: i.accountLabel })),
  );
  const known = directory.hostIds().join(', ') || 'none';

  // Run host and targets.
  const runHost = settings['host.runs'];
  const targets: PlannedTarget[] = [];
  let runInstances: LaunchInstance[] | null = null;
  if (runHost === null) {
    problems.push({ field: 'host.runs', message: 'Pick a host for runs.' });
  } else if (runHost === MANUAL_HOST_ID) {
    problems.push({
      field: 'host.runs',
      message:
        'The manual host has no runner: manual runs go through "New manual run". Pick a T3 host for runs.',
    });
  } else if (!directory.has(runHost)) {
    problems.push({
      field: 'host.runs',
      message: `ArtSCII has no runner for host ${runHost}, so nothing would pick these runs up. Pick one of: ${known}.`,
    });
  } else {
    const report = reports.get(runHost)!;
    runInstances = instancesOf(runHost);
    if (!report.health.ok) {
      warnings.push({
        field: 'host.runs',
        // The problem is a sentence of its own, so its full stop goes before the closing bracket is added.
        message: `Host ${runHost} is offline${report.health.problem ? ` (${report.health.problem.replace(/\.$/, '')})` : ''}. The runs stay queued until T3 answers there.`,
      });
    }
    if (report.capabilitiesProblem) {
      problems.push({ field: 'targets', message: report.capabilitiesProblem });
    }
  }
  if (request.targets.length === 0) {
    problems.push({ field: 'targets', message: 'Pick at least one target.' });
  }
  // One model at two efforts is two targets, so a batch can compare efforts; the same model at the same effort twice
  // is a slip. The key is made once the effort is matched, so `high` and `effort=high` count as the same.
  const seenTargets = new Set<string>();
  let notUsed = false;
  const batchEffort = settings['run.effort'];
  for (const t of request.targets) {
    if (runInstances === null) continue;
    const instance = runInstances.find((i) => i.providerInstanceId === t.providerInstanceId);
    const model = instance?.models.find((m) => m.slug === t.model);
    const refused = instance?.refusedModels.find((m) => m.slug === t.model);
    if (instance && model && !instance.accountUsable) {
      // The account, not the instance: the same account on another host or under another instance id is refused
      // the same way, because the mark sits on its one account row (ADR 0024).
      notUsed = true;
      problems.push({
        field: 'targets',
        message: `${t.model} on ${instance.accountLabel} (${t.providerInstanceId}) cannot run: ${notUsedText(instance.accountLabel)}. Pick a target on another account, or mark ${instance.accountLabel} as used there.`,
      });
    } else if (instance && model) {
      const fromTarget = t.effort !== undefined;
      const effort = fromTarget ? (t.effort ?? null) : batchEffort;
      const name = `${t.model} on ${instance.accountLabel} (${t.providerInstanceId})`;
      const match = matchEffort(instance.options, effort);
      let options: Record<string, string>;
      if (match.ok) options = match.options;
      else if (match.reason === 'none' && !fromTarget) {
        // The batch's effort cannot apply to an instance that takes none; the run is stored as the provider's
        // default, so its results stay apart from the runs at the batch's effort.
        options = {};
        warnings.push({
          field: 'targets',
          message: `${name} takes no reasoning effort, so it runs at the provider's default instead of "${effort}". Its results are shown apart from those at "${effort}".`,
        });
      } else {
        const where = fromTarget ? '' : " (the batch's reasoning effort)";
        problems.push({
          field: 'targets',
          message:
            match.reason === 'none'
              ? `${name} takes no reasoning effort, so "${effort}" cannot be sent. Set its effort to "Provider default".`
              : `${name} has no reasoning effort "${effort}"${where}: it offers ${offeredEffortsText(instance.options)}. Pick one of those or "Provider default".`,
        });
        continue;
      }
      const key = `${t.providerInstanceId}/${t.model}/${JSON.stringify(options)}`;
      if (seenTargets.has(key)) {
        problems.push({
          field: 'targets',
          message: `${name} at ${effortText(options)} is picked twice.`,
        });
        continue;
      }
      seenTargets.add(key);
      targets.push({
        providerInstanceId: instance.providerInstanceId,
        model: model.slug,
        family: model.family,
        harness: instance.harness,
        accountLabel: instance.accountLabel,
        options,
        effortFrom: fromTarget ? 'target' : 'batch',
      });
    } else if (refused) {
      problems.push({
        field: 'targets',
        message: `${t.model} on ${t.providerInstanceId} cannot be a target: ${refused.reason}.`,
      });
    } else {
      problems.push({
        field: 'targets',
        message: `Host ${String(runHost)} offers no ${t.model} on ${t.providerInstanceId}. Reload the page: its capabilities may have changed.`,
      });
    }
  }

  // Judge panel on the judge host. It is resolved for every preview, so the dialog shows how it stands, but only a
  // batch that judges needs it: an unresolved member, or no judge host, refuses only that batch.
  const judging = request.judge === true;
  const judgeHost = settings['host.judges'];
  if (
    judging &&
    judgeHost !== null &&
    reports.get(judgeHost) &&
    !reports.get(judgeHost)!.health.ok
  ) {
    warnings.push({
      field: 'host.judges',
      message: `The judge host ${judgeHost} is offline; judge runs will wait until T3 answers there.`,
    });
  }
  // A label must name an account the user named (accountForLabel). The fake hosts' canned labels have no
  // account rows, so they pass as they are.
  const panel = resolvePanel(snapshot.settings['judge.panel'], {
    judgeHostId: judgeHost,
    instances: judgeHost === null ? null : instancesOf(judgeHost),
    knownLabels,
    checkLabel: labelChecker(db, knownLabels),
  });
  // Labels of the judge host's accounts marked "not used", to tell a member refused for that from other reasons.
  const notUsedOnJudgeHost = new Set(
    (judgeHost === null ? [] : (instancesOf(judgeHost) ?? []))
      .filter((i) => !i.accountUsable)
      .map((i) => i.accountLabel.trim().toLowerCase()),
  );
  if (judging) {
    for (const member of panel) {
      if (!member.ok) {
        if (member.member.accounts.some((a) => notUsedOnJudgeHost.has(a.trim().toLowerCase()))) {
          notUsed = true;
        }
        problems.push({
          field: 'panel',
          message: `${member.message} Or launch the batch without judging.`,
        });
      }
    }
  }
  const judges = judging ? panel.flatMap((m) => (m.ok ? [m.judge] : [])) : [];

  const est = estimate(
    prompts.length,
    targets,
    settings['run.repeats'],
    runHost ?? '',
    judges,
    deps.limits,
    // The key from the host's capabilities, so an instance whose own cache reports no limits still finds its
    // account through another host's report. It stays on the server.
    (hostId, instance) =>
      reports.get(hostId)?.capabilities.find((c) => c.providerInstanceId === instance)
        ?.accountKey ?? null,
  );
  if (est.runs > MAX_BATCH_RUNS) {
    problems.push({
      field: null,
      message: `This batch would start ${est.runs} runs; the most one launch may start is ${MAX_BATCH_RUNS}. Pick fewer prompts, targets or repeats.`,
    });
  }

  return {
    request,
    preview: {
      ok: problems.length === 0,
      problems,
      warnings,
      settings,
      sources,
      estimate: est,
      panel,
    },
    snapshot,
    prompts,
    targets,
    judges,
    notUsed,
  };
}

/**
 * Why a panel label names no account the user named, or null when it does (`accountForLabel`). The fake hosts'
 * canned labels pass, so the fake launcher can resolve a panel. Shared by the launch and a single judge run.
 */
export function labelChecker(
  db: Db,
  knownLabels: { hostId: string; accountLabel: string }[],
): (label: string) => string | null {
  const fakeLabels = new Set(
    knownLabels.filter((k) => k.hostId.startsWith(FAKE_HOST_PREFIX)).map((k) => k.accountLabel),
  );
  return (label) => {
    if (fakeLabels.has(label)) return null;
    try {
      accountForLabel(db, label);
      return null;
    } catch (err) {
      if (err instanceof AccountError) return err.message;
      throw err;
    }
  };
}

export async function previewLaunch(deps: LaunchDeps, body: unknown): Promise<LaunchPreview> {
  return (await plan(deps, body)).preview;
}

/** The options as the `target` table keys them: keys sorted, as the judge store writes them (ADR 0019). */
function optionsJson(options: Record<string, string>): string {
  return JSON.stringify(
    Object.fromEntries(Object.entries(options).sort(([a], [b]) => a.localeCompare(b))),
  );
}

/**
 * Finds the target row for an instance, model and options, or adds it (the key the runner seeds by). A target is a model
 * at one effort, so results never pool two efforts. Returns null for a disabled target.
 */
function targetId(db: Db, hostId: string, t: PlannedTarget, at: string): string | null {
  // The judge store's label, so a judge and a launch that share a target row agree on its name.
  const level = Object.values(t.options).join(' ');
  const label = `${hostId} / ${t.accountLabel} / ${t.model}${level ? ` ${level}` : ''}`;
  const options = optionsJson(t.options);
  const existing = db
    .prepare<[string, string, string, string], { id: string; enabled: number }>(
      `SELECT id, enabled FROM target
       WHERE host_id = ? AND provider_instance_id = ? AND model = ? AND options_json = ?`,
    )
    .get(hostId, t.providerInstanceId, t.model, options);
  if (existing) {
    if (existing.enabled !== 1) return null;
    // Harness, family and label follow the report: the host's cache is what says what an instance is.
    db.prepare('UPDATE target SET harness = ?, family = ?, label = ? WHERE id = ?').run(
      t.harness,
      t.family,
      label,
      existing.id,
    );
    return existing.id;
  }
  const id = nextId();
  // The account seeding gave the instance's default-options target; a target at another effort shares it.
  db.prepare(
    `INSERT INTO target (id, host_id, account_id, provider_instance_id, harness, model, family, options_json,
                         label, enabled, created_at)
     VALUES (@id, @hostId,
             (SELECT account_id FROM target WHERE host_id = @hostId AND provider_instance_id = @instance
                AND account_id IS NOT NULL LIMIT 1),
             @instance, @harness, @model, @family, @options, @label, 1, @at)`,
  ).run({
    id,
    hostId,
    instance: t.providerInstanceId,
    harness: t.harness,
    model: t.model,
    family: t.family,
    options,
    label,
    at,
  });
  return id;
}

// Monotonic, so runs created in the same millisecond keep their order on the board.
const nextId = monotonicFactory();

export async function launchBatch(deps: LaunchDeps, body: unknown): Promise<LaunchCreated> {
  const { db, queue } = deps;
  const now = deps.now ?? (() => new Date());
  const planned = await plan(deps, body);
  if (!planned.preview.ok || !planned.request || !planned.snapshot || !planned.preview.settings) {
    // 422 when an account marked "not used" is the reason: the request is well formed, the batch is not allowed.
    throw new LaunchRefused(planned.notUsed ? 422 : 400, planned.preview);
  }
  const request = planned.request;
  const expected = planned.preview.settings;
  const runHost = expected['host.runs']!;
  // Null only when the batch does not judge: a judging batch without a judge host is refused in plan().
  const judgeHost = expected['host.judges'];

  const runIds: string[] = [];
  const batchId = db.transaction(() => {
    const batch = createBatch(
      db,
      { presetId: request.presetId, override: request.override, note: request.note ?? null },
      now(),
    );
    // The capabilities were read before this transaction; a settings change in between would launch runs the
    // dialog never showed.
    const stored = launchSettings(batch.snapshot).settings;
    if (JSON.stringify(stored) !== JSON.stringify(expected)) {
      throw new LaunchRefused(409, {
        ...planned.preview,
        ok: false,
        problems: [
          {
            field: null,
            message:
              'The settings changed while the batch was being created. Check the preview and launch again.',
          },
        ],
      });
    }
    const at = batch.snapshot.resolvedAt;
    const targets = planned.targets.map((t) => {
      const id = targetId(db, runHost, t, at);
      if (id === null) {
        throw new LaunchRefused(409, {
          ...planned.preview,
          ok: false,
          problems: [
            {
              field: 'targets',
              message: `The target ${t.model} at ${effortText(t.options)} on ${t.accountLabel} (${runHost}) is disabled. Pick another target.`,
            },
          ],
        });
      }
      return { ...t, id };
    });
    const record: BatchLaunchRecord = {
      format: 3,
      runHost,
      judge: request.judge === true,
      judgeHost,
      prompts: planned.prompts.map((p) => ({ slug: p.slug, version: p.version })),
      targets: targets.map((t) => ({
        targetId: t.id,
        providerInstanceId: t.providerInstanceId,
        model: t.model,
        accountLabel: t.accountLabel,
        options: t.options,
        effortFrom: t.effortFrom,
      })),
      panel: planned.judges,
    };
    db.prepare(
      `UPDATE batch SET settings_json = json_set(settings_json, '$.launch', json(?)) WHERE id = ?`,
    ).run(JSON.stringify(record), batch.id);

    // The run stores the options its job sends to `t3`: the runner passes the payload's options as they are.
    const insertRun = db.prepare(
      `INSERT INTO run (id, batch_id, prompt_version_id, target_id, purpose, mode, web_allowed,
                        subagents_allowed, solid_backing_allowed, composed_sha256, status, created_at,
                        options_json)
       VALUES (@id, @batchId, @promptVersionId, @targetId, 'generate', @mode, @web, @subagents, @solidBacking,
               @sha256, 'queued', @at, @options)`,
    );
    const mode = expected['run.mode'];
    for (const prompt of planned.prompts) {
      const composed = composeFromRow(prompt, {
        mode,
        webAllowed: expected['run.webSearch'],
        subagentsAllowed: expected['run.subagents'],
        solidBackingAllowed: expected['run.solidBacking'],
      });
      for (const target of targets) {
        for (let repeat = 0; repeat < expected['run.repeats']; repeat++) {
          const id = nextId();
          insertRun.run({
            id,
            batchId: batch.id,
            promptVersionId: prompt.id,
            targetId: target.id,
            mode,
            web: composed.webAllowed ? 1 : 0,
            subagents: composed.subagentsAllowed ? 1 : 0,
            solidBacking: dbFlag(composed.solidBackingAllowed),
            sha256: composed.sha256,
            at,
            options: optionsJson(target.options),
          });
          queue.enqueueRun({
            runId: id,
            hostId: runHost,
            prompt: { slug: prompt.slug, version: prompt.version },
            mode,
            message: composed.text,
            target: {
              providerInstanceId: target.providerInstanceId,
              model: target.model,
              options: target.options,
            },
            threadId: null,
            threadLink: null,
          });
          runIds.push(id);
        }
      }
    }
    return batch.id;
  })();
  return { batchId, runIds, preview: planned.preview };
}
