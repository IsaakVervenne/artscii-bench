// An account marked "not used" in Settings → Accounts (ADR 0024): the launch refuses its targets and judges
// with 422 on every host that reports it, the dialog's options say so, and runs already made on it still show.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LaunchRequest } from '@artscii/shared/batches';
import type { TargetCapability } from '@artscii/shared/launcher';
import type { JudgeMember } from '@artscii/shared/settings';
import { setAccountUsable } from '../accounts/store.ts';
import type { Db } from '../db/database.ts';
import { createJobQueue, type JobQueue } from '../jobs/queue.ts';
import { migratedTestDb } from '../jobs/test-helpers.ts';
import { importPrompts } from '../prompts/import.ts';
import { saveGlobalSettings } from '../settings/service.ts';
import { boardSnapshot } from './board.ts';
import { createLauncherDirectory, type LauncherDirectory } from './directory.ts';
import { launchBatch, LaunchRefused, previewLaunch, type LaunchDeps } from './launch.ts';

const AT = '2026-12-03T12:00:00.000Z';
const now = () => new Date(AT);
const KEY_TWO = 'a'.repeat(64);
const KEY_ONE = 'g'.repeat(64);

const capability = (
  hostId: string,
  providerInstanceId: string,
  accountKey: string,
): TargetCapability => ({
  hostId,
  providerInstanceId,
  harness: 'claudeAgent',
  authKind: 'subscription',
  accountKey,
  label: 'Claude (cache name)',
  models: [
    { slug: 'claude-opus-5-5', family: 'claude', isDefault: true },
    { slug: 'claude-haiku-5-5', family: 'claude', isDefault: false },
  ],
  refusedModels: [],
  options: [{ id: 'effort', values: ['low', 'high'], default: 'high' }],
});

// Claude 1 reports from two hosts under different instance ids; the account key ties them to one account row. Claude 2, not
// Claude 4: the default reserved accounts (Claude 3, Claude 4) may not sit on a judge panel.
const HOSTS: Record<string, TargetCapability[]> = {
  notebook: [
    capability('notebook', 'claudeAgent', KEY_TWO),
    capability('notebook', 'claudeAgent_claude_5', KEY_ONE),
  ],
  studio: [capability('studio', 'claudeAgent', KEY_TWO), capability('studio', 'one_here', KEY_ONE)],
};

let db: Db;
let cleanup: () => void;
let queue: JobQueue;
let directory: LauncherDirectory;
let deps: LaunchDeps;

beforeEach(() => {
  ({ db, cleanup } = migratedTestDb('artscii-not-used-'));
  importPrompts(db);
  const account = db.prepare(
    `INSERT INTO account (id, key_hash, label, label_source, kind, created_at, updated_at)
     VALUES (?, ?, ?, 'user', 'subscription', ?, ?)`,
  );
  account.run('01ACCOUNTTWO', KEY_TWO, 'Claude 2', AT, AT);
  account.run('01ACCOUNTONE', KEY_ONE, 'Claude 1', AT, AT);
  queue = createJobQueue({ db, now });
  directory = createLauncherDirectory({ db, now });
  for (const [hostId, caps] of Object.entries(HOSTS)) {
    directory.register(hostId, {
      health: () =>
        Promise.resolve({ hostId, ok: true, t3Version: 'v', checkedAt: AT, problem: null }),
      capabilities: () => Promise.resolve(caps),
    });
  }
  deps = { db, queue, directory, now };
});
afterEach(() => cleanup());

const markOne = (usable: boolean) => setAccountUsable(db, '01ACCOUNTONE', { usable }, now());

function request(
  runHost: string,
  targets: LaunchRequest['targets'],
  over: Partial<LaunchRequest> = {},
): LaunchRequest {
  return {
    presetId: null,
    override: { 'host.runs': runHost, 'run.repeats': 1 },
    prompts: [{ slug: 'tulip-bloom', version: 1 }],
    targets,
    note: null,
    ...over,
  };
}

async function refusal(body: LaunchRequest): Promise<LaunchRefused> {
  try {
    await launchBatch(deps, body);
  } catch (err) {
    if (err instanceof LaunchRefused) return err;
    throw err;
  }
  throw new Error('The launch was not refused.');
}

function setPanel(panel: JudgeMember[], judgeHost: string) {
  saveGlobalSettings(db, { values: { 'judge.panel': panel, 'host.judges': judgeHost } }, now());
}

const OPUS_ONE_FIRST: JudgeMember = {
  family: 'claude',
  model: 'claude-opus-5-5',
  level: 'high',
  accounts: ['Claude 1', 'Claude 2'],
};

describe('an account marked "not used"', () => {
  it('is usable by default, so a new account launches as before', async () => {
    const created = await launchBatch(
      deps,
      request('notebook', [
        { providerInstanceId: 'claudeAgent_claude_5', model: 'claude-opus-5-5' },
      ]),
    );
    expect(created.runIds).toHaveLength(1);
  });

  it('shows its instances as not usable on every host that reports it', async () => {
    markOne(false);
    const hosts = await directory.launchHosts();
    const usable = hosts.flatMap((h) =>
      h.instances.map((i) => [h.id, i.providerInstanceId, i.accountLabel, i.accountUsable]),
    );
    expect(usable).toEqual([
      ['notebook', 'claudeAgent', 'Claude 2', true],
      ['notebook', 'claudeAgent_claude_5', 'Claude 1', false],
      ['studio', 'claudeAgent', 'Claude 2', true],
      ['studio', 'one_here', 'Claude 1', false],
    ]);
  });

  it('refuses its targets with 422 on both hosts, and launches them again once marked used', async () => {
    markOne(false);
    for (const [host, instance] of [
      ['notebook', 'claudeAgent_claude_5'],
      ['studio', 'one_here'],
    ] as const) {
      const body = request(host, [
        { providerInstanceId: 'claudeAgent', model: 'claude-opus-5-5' },
        { providerInstanceId: instance, model: 'claude-haiku-5-5' },
      ]);
      const refused = await refusal(body);
      expect(refused.statusCode).toBe(422);
      expect(refused.preview.problems).toEqual([
        {
          field: 'targets',
          message: `claude-haiku-5-5 on Claude 1 (${instance}) cannot run: Claude 1 is marked "not used" in Settings → Accounts. Pick a target on another account, or mark Claude 1 as used there.`,
        },
      ]);
      // The preview says the same, so the dialog shows it before the launch.
      const preview = await previewLaunch(deps, body);
      expect(preview.ok).toBe(false);
      expect(preview.problems).toEqual(refused.preview.problems);
    }
    expect(db.prepare('SELECT count(*) AS n FROM run').get()).toEqual({ n: 0 });

    markOne(true);
    const created = await launchBatch(
      deps,
      request('studio', [{ providerInstanceId: 'one_here', model: 'claude-haiku-5-5' }]),
    );
    expect(created.runIds).toHaveLength(1);
  });

  it('keeps other refusals at 400', async () => {
    const refused = await refusal(
      request('notebook', [{ providerInstanceId: 'claudeAgent', model: 'no-such-model' }]),
    );
    expect(refused.statusCode).toBe(400);
  });

  it('skips it as a judge: the member takes its next listed account', async () => {
    setPanel([OPUS_ONE_FIRST], 'studio');
    const before = await previewLaunch(
      deps,
      request('notebook', [{ providerInstanceId: 'claudeAgent', model: 'claude-opus-5-5' }], {
        judge: true,
      }),
    );
    expect(before.panel[0]).toMatchObject({ ok: true, judge: { accountLabel: 'Claude 1' } });

    markOne(false);
    const created = await launchBatch(
      deps,
      request('notebook', [{ providerInstanceId: 'claudeAgent', model: 'claude-opus-5-5' }], {
        judge: true,
      }),
    );
    expect(created.preview.panel[0]).toMatchObject({
      ok: true,
      judge: { hostId: 'studio', accountLabel: 'Claude 2', providerInstanceId: 'claudeAgent' },
    });
  });

  it('refuses a judging batch with 422 when the not-used account was the only choice, on either judge host', async () => {
    markOne(false);
    for (const judgeHost of ['notebook', 'studio']) {
      setPanel([{ ...OPUS_ONE_FIRST, accounts: ['Claude 1'] }], judgeHost);
      const body = request(
        'notebook',
        [{ providerInstanceId: 'claudeAgent', model: 'claude-opus-5-5' }],
        { judge: true },
      );
      const refused = await refusal(body);
      expect(refused.statusCode).toBe(422);
      const panel = refused.preview.problems.filter((p) => p.field === 'panel');
      expect(panel).toHaveLength(1);
      expect(panel[0]!.message).toContain(
        `Panel member claude-opus-5-5 (claude) cannot be resolved on host ${judgeHost}: Claude 1 is marked "not used" in Settings → Accounts.`,
      );
      // Without judging, the panel does not stop the batch.
      const created = await launchBatch(deps, { ...body, judge: false });
      expect(created.runIds).toHaveLength(1);
    }
  });

  it('leaves runs already made on the account on the run board', async () => {
    const created = await launchBatch(
      deps,
      request('notebook', [
        { providerInstanceId: 'claudeAgent_claude_5', model: 'claude-opus-5-5' },
      ]),
    );
    markOne(false);
    const board = boardSnapshot(db, { now });
    const runIds = board.batches.flatMap((b) => b.runs.map((r) => r.id));
    expect(runIds).toEqual(created.runIds);
  });
});
