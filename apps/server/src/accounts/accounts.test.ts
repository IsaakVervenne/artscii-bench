import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ACCOUNTS_PATH,
  MAX_PARALLEL_LIMIT,
  accountLabelPath,
  accountMaxParallelPath,
  accountUsablePath,
  type AccountView,
} from '@artscii/shared/accounts';
import type { TargetCapability } from '@artscii/shared/launcher';
import { STATE_CHANGE_HEADERS } from '@artscii/shared/security';
import { buildApp } from '../app.ts';
import type { Db } from '../db/database.ts';
import { migratedTestDb } from '../jobs/test-helpers.ts';
import { recordHostHealth, seedTargets } from '../launcher/t3cli.ts';
import { accountRoutes } from './routes.ts';
import { AccountError, accountForLabel, placeholderLabel } from './store.ts';

const cap = (instance: string, key: string, label = 'Claude-3'): TargetCapability => ({
  hostId: 'notebook',
  providerInstanceId: instance,
  harness: 'claudeAgent',
  authKind: 'subscription',
  accountKey: key.repeat(64),
  label,
  models: [{ slug: 'claude-haiku-5-5', family: 'claude', isDefault: true }],
  refusedModels: [],
  options: [],
});

let db: Db;
let cleanup: () => void;
let app: FastifyInstance;

beforeEach(() => {
  ({ db, cleanup } = migratedTestDb('artscii-accounts-'));
  recordHostHealth(db, {
    hostId: 'notebook',
    ok: true,
    t3Version: 'v',
    checkedAt: '2026-11-27T10:00:00.000Z',
    problem: null,
  });
  app = buildApp();
  accountRoutes(app, { db, now: () => new Date('2026-11-27T12:00:00.000Z') });
});
afterEach(async () => {
  await app.close();
  cleanup();
});

const list = async () => (await app.inject({ url: ACCOUNTS_PATH })).json<AccountView[]>();
const rename = (id: string, label: unknown) =>
  app.inject({
    method: 'PUT',
    url: accountLabelPath(id),
    headers: STATE_CHANGE_HEADERS,
    payload: { label },
  });

describe('account labels', () => {
  it('seeds a placeholder, never the display name or instance id as a real label', async () => {
    seedTargets(db, 'notebook', [
      cap('claudeAgent_claude_3', 'a', 'Claude 2'),
      cap('claudeAgent', 'b', 'Claude 4'),
    ]);
    const accounts = await list();
    expect(accounts.map((a) => [a.label, a.labelSource])).toEqual([
      ['? claudeAgent on notebook', 'seeded'],
      ['? claudeAgent_claude_3 on notebook', 'seeded'],
    ]);
    expect(accounts[0]!.seenAs).toEqual(['notebook / claudeAgent']);
    // A settings label that equals a display name does not resolve to the seeded account.
    expect(() => accountForLabel(db, 'Claude 2')).toThrow(/No account is labelled "Claude 2"/);
    expect(() => accountForLabel(db, '? claudeAgent on notebook')).toThrow(/placeholder/);
    expect(JSON.stringify(accounts)).not.toMatch(/aaaa|bbbb/);
  });

  it('placeholders stay unique and within 40 characters', () => {
    seedTargets(db, 'notebook', [cap('claudeAgent_a_very_long_instance_id_indeed', 'a')]);
    const second = placeholderLabel(db, 'notebook', 'claudeAgent_a_very_long_instance_id_indeed');
    expect(second.length).toBeLessThanOrEqual(40);
    expect(second.endsWith(' #2')).toBe(true);
  });

  it('the user sets a label; it resolves only with the same spelling', async () => {
    seedTargets(db, 'notebook', [cap('claudeAgent', 'b')]);
    const [account] = await list();
    const res = await rename(account!.id, ' Claude 4 ');
    expect(res.statusCode).toBe(200);
    expect(res.json<AccountView>()).toMatchObject({ label: 'Claude 4', labelSource: 'user' });
    expect(accountForLabel(db, 'Claude 4').id).toBe(account!.id);
    expect(() => accountForLabel(db, 'claude 4')).toThrow(/labelled "Claude 4", not "claude 4"/);
    // A later capability report keeps the user's label.
    seedTargets(db, 'notebook', [cap('claudeAgent', 'b', 'Claude')]);
    expect((await list())[0]!.label).toBe('Claude 4');
  });

  it('refuses a duplicate (ignoring case), a "?" label, a long one and an unknown account', async () => {
    seedTargets(db, 'notebook', [cap('claudeAgent', 'b'), cap('claudeAgent_claude_3', 'a')]);
    const [a, b] = await list();
    expect((await rename(a!.id, 'Claude 2')).statusCode).toBe(200);
    const dup = await rename(b!.id, 'claude 2');
    expect(dup.statusCode).toBe(409);
    expect(dup.json<{ error: string }>().error).toMatch(/already labelled "claude 2"/);
    expect((await rename(b!.id, '? mine')).statusCode).toBe(400);
    const long = await rename(b!.id, 'x'.repeat(41));
    expect(long.statusCode).toBe(400);
    // The page shows these sentences under the field, so they read as page text, not API docs.
    expect(long.json<{ error: string }>().error).toBe(
      'The label was not saved: keep an account label under 40 characters.',
    );
    expect((await rename(b!.id, '  ')).json<{ error: string }>().error).toBe(
      'The label was not saved: an account label cannot be empty.',
    );
    expect((await rename('nope', 'Claude 3')).statusCode).toBe(404);
    // The database refuses a duplicate too, whatever the code does.
    expect(() =>
      db.prepare('UPDATE account SET label = ? WHERE id = ?').run('Claude 2', b!.id),
    ).toThrow(/UNIQUE/);
  });

  it('a label change needs the state-change header', async () => {
    seedTargets(db, 'notebook', [cap('claudeAgent', 'b')]);
    const [account] = await list();
    const res = await app.inject({
      method: 'PUT',
      url: accountLabelPath(account!.id),
      payload: { label: 'Claude 4' },
    });
    expect(res.statusCode).toBe(403);
    expect(() => accountForLabel(db, 'Claude 4')).toThrow(AccountError);
  });
});

describe('max_parallel per account', () => {
  const setMax = (
    id: string,
    payload: unknown,
    headers: Record<string, string> = STATE_CHANGE_HEADERS,
  ) =>
    app.inject({
      method: 'PUT',
      url: accountMaxParallelPath(id),
      headers,
      payload: payload as object,
    });

  it('sets a whole number from 1 to the limit and refuses anything else', async () => {
    seedTargets(db, 'notebook', [cap('claudeAgent', 'b')]);
    const [account] = await list();
    expect(account!.maxParallel).toBe(1);
    const ok = await setMax(account!.id, { maxParallel: 3 });
    expect(ok.statusCode).toBe(200);
    expect(ok.json<AccountView>().maxParallel).toBe(3);
    for (const bad of [
      { maxParallel: 0 },
      { maxParallel: MAX_PARALLEL_LIMIT + 1 },
      { maxParallel: 1.5 },
      { maxParallel: '2' },
      {},
    ]) {
      const res = await setMax(account!.id, bad);
      expect(res.statusCode).toBe(400);
      expect(res.json<{ error: string }>().error).toBe(
        `Turns at once is a whole number from 1 to ${MAX_PARALLEL_LIMIT}.`,
      );
    }
    expect((await setMax('nope', { maxParallel: 2 })).statusCode).toBe(404);
    expect((await list())[0]!.maxParallel).toBe(3);
  });

  it('needs the state-change header', async () => {
    seedTargets(db, 'notebook', [cap('claudeAgent', 'b')]);
    const [account] = await list();
    expect((await setMax(account!.id, { maxParallel: 2 }, {})).statusCode).toBe(403);
    expect((await list())[0]!.maxParallel).toBe(1);
  });
});

describe('the "not used" flag per account', () => {
  const setUsable = (
    id: string,
    payload: unknown,
    headers: Record<string, string> = STATE_CHANGE_HEADERS,
  ) =>
    app.inject({ method: 'PUT', url: accountUsablePath(id), headers, payload: payload as object });

  it('starts usable, flips both ways and survives a new report from another host', async () => {
    seedTargets(db, 'notebook', [cap('claudeAgent_claude_5', 'g', 'Claude 1')]);
    const [account] = await list();
    expect(account!.usable).toBe(true);
    const off = await setUsable(account!.id, { usable: false });
    expect(off.statusCode).toBe(200);
    expect(off.json<AccountView>()).toMatchObject({ usable: false });
    // The same account seen on a second host stays one row, still not used.
    recordHostHealth(db, {
      hostId: 'studio',
      ok: true,
      t3Version: 'v',
      checkedAt: '2026-11-27T10:00:00.000Z',
      problem: null,
    });
    seedTargets(db, 'studio', [{ ...cap('one_elsewhere', 'g', 'Claude 1'), hostId: 'studio' }]);
    const accounts = await list();
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      usable: false,
      seenAs: ['notebook / claudeAgent_claude_5', 'studio / one_elsewhere'],
    });
    expect((await setUsable(account!.id, { usable: true })).json<AccountView>().usable).toBe(true);
  });

  it('refuses anything but a boolean, an unknown account and a request without the header', async () => {
    seedTargets(db, 'notebook', [cap('claudeAgent', 'b')]);
    const [account] = await list();
    for (const bad of [{ usable: 'false' }, { usable: 0 }, {}]) {
      const res = await setUsable(account!.id, bad);
      expect(res.statusCode).toBe(400);
      expect(res.json<{ error: string }>().error).toBe(
        'Send { "usable": true } or { "usable": false }.',
      );
    }
    expect((await setUsable('nope', { usable: false })).statusCode).toBe(404);
    expect((await setUsable(account!.id, { usable: false }, {})).statusCode).toBe(403);
    expect((await list())[0]!.usable).toBe(true);
  });
});
