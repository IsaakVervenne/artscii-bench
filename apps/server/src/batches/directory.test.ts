import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TargetCapability } from '@artscii/shared/launcher';
import type { Db } from '../db/database.ts';
import { migratedTestDb } from '../jobs/test-helpers.ts';
import { instanceAccount } from './directory.ts';

const accountLabelFor = (...args: Parameters<typeof instanceAccount>) =>
  instanceAccount(...args).label;

let db: Db;
let cleanup: () => void;

beforeEach(() => {
  ({ db, cleanup } = migratedTestDb('artscii-directory-'));
});
afterEach(() => cleanup());

const capability = (
  accountKey: string | null,
  label = 'Claude (cache name)',
): TargetCapability => ({
  hostId: 'notebook',
  providerInstanceId: 'claudeAgent',
  harness: 'claudeAgent',
  authKind: 'subscription',
  accountKey,
  label,
  models: [{ slug: 'claude-opus-5-5', family: 'claude', isDefault: true }],
  refusedModels: [],
  options: [],
});

describe('instanceAccount', () => {
  it('takes the label of the account row with the same key, placeholder or named', () => {
    db.prepare(
      `INSERT INTO account (id, key_hash, label, label_source, kind, created_at, updated_at)
       VALUES ('01A', ?, 'Claude 1', 'user', 'subscription', 'x', 'x'), ('01B', ?, '? claudeAgent on studio', 'seeded', 'subscription', 'x', 'x')`,
    ).run('a'.repeat(64), 'b'.repeat(64));
    expect(accountLabelFor(db, 'notebook', capability('a'.repeat(64)))).toBe('Claude 1');
    expect(accountLabelFor(db, 'studio', capability('b'.repeat(64)))).toBe(
      '? claudeAgent on studio',
    );
  });

  it('never lets a cache display name pass for a label on a real host, but keeps the fake hosts canned ones', () => {
    expect(accountLabelFor(db, 'notebook', capability('c'.repeat(64), 'Claude 1'))).toBe(
      '? claudeAgent on notebook',
    );
    expect(accountLabelFor(db, 'notebook', capability(null, 'Claude 1'))).toBe(
      '? claudeAgent on notebook',
    );
    expect(accountLabelFor(db, 'fake-notebook', capability('fake-acct-1', ' Claude 1 '))).toBe(
      'Claude 1',
    );
  });

  it('reads the "not used" mark of the account row, the same on every host that reports the key', () => {
    db.prepare(
      `INSERT INTO account (id, key_hash, label, label_source, kind, usable, created_at, updated_at)
       VALUES ('01A', ?, 'Claude 1', 'user', 'subscription', 0, 'x', 'x'), ('01B', ?, 'Claude 2', 'user', 'subscription', 1, 'x', 'x')`,
    ).run('a'.repeat(64), 'b'.repeat(64));
    expect(instanceAccount(db, 'notebook', capability('a'.repeat(64)))).toEqual({
      label: 'Claude 1',
      usable: false,
    });
    expect(instanceAccount(db, 'rack', capability('a'.repeat(64)))).toEqual({
      label: 'Claude 1',
      usable: false,
    });
    expect(instanceAccount(db, 'notebook', capability('b'.repeat(64))).usable).toBe(true);
    // No row: a new account is usable until the user marks it.
    expect(instanceAccount(db, 'notebook', capability('c'.repeat(64))).usable).toBe(true);
    expect(instanceAccount(db, 'fake-notebook', capability('fake-acct-1', 'Claude 1')).usable).toBe(
      true,
    );
  });
});
