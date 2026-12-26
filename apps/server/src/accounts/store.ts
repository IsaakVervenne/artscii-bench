// Account labels (ADR 0009): settings name accounts by label, so a label is unique
// without regard to case, at most 40 characters, and set by the user. The runner seeds new accounts with a
// placeholder that starts with "?" and is marked `seeded`; `accountForLabel` never resolves a placeholder, so a
// seeded row can never silently become the account a judge setting meant.
import { MAX_PARALLEL_LIMIT, type AccountView, type LabelSource } from '@artscii/shared/accounts';
import { accountLabelSchema } from '@artscii/shared/settings';
import type { Db } from '../db/database.ts';

export const MAX_LABEL = 40;

export class AccountError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode: number) {
    super(message);
    this.name = 'AccountError';
    this.statusCode = statusCode;
  }
}

interface AccountRow {
  id: string;
  label: string;
  label_source: LabelSource;
  kind: string;
  max_parallel: number;
  usable: number;
  created_at: string;
  updated_at: string;
}

const labelTaken = (db: Db, label: string, exceptId: string | null) =>
  db
    .prepare<[string, string], { id: string }>(
      'SELECT id FROM account WHERE label = ? COLLATE NOCASE AND id IS NOT ?',
    )
    .get(label, exceptId ?? '') !== undefined;

/**
 * A placeholder for a new account: `? <instance> on <host>`, cut to 40 characters, with a number added when
 * another account already has it. The "?" says nobody named the account yet.
 */
export function placeholderLabel(db: Db, hostId: string, instanceId: string): string {
  const base = `? ${instanceId} on ${hostId}`;
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? '' : ` #${n}`;
    const label = base.slice(0, MAX_LABEL - suffix.length) + suffix;
    if (!labelTaken(db, label, null)) return label;
  }
}

export function listAccounts(db: Db): AccountView[] {
  const rows = db
    .prepare<[], AccountRow>(
      `SELECT id, label, label_source, kind, max_parallel, usable, created_at, updated_at FROM account
       ORDER BY label COLLATE NOCASE`,
    )
    .all();
  const seen = db.prepare<[string], { host_id: string; provider_instance_id: string }>(
    `SELECT DISTINCT host_id, provider_instance_id FROM target
     WHERE account_id = ? AND provider_instance_id IS NOT NULL ORDER BY host_id, provider_instance_id`,
  );
  return rows.map((r) => ({
    id: r.id,
    label: r.label,
    labelSource: r.label_source,
    kind: r.kind,
    maxParallel: r.max_parallel,
    usable: r.usable === 1,
    seenAs: seen.all(r.id).map((s) => `${s.host_id} / ${s.provider_instance_id}`),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

/**
 * Sets the label the user chose. Labels already stored in settings or presets are left as they are; a launch whose
 * judge names a label no account has is refused at launch (`accountForLabel`), with the label to fix.
 */
export function setAccountLabel(db: Db, id: string, input: unknown, now: Date): AccountView {
  const parsed = accountLabelSchema.safeParse(
    input && typeof input === 'object' ? (input as { label?: unknown }).label : undefined,
  );
  if (!parsed.success) {
    throw new AccountError(
      // Shown under the Label field in Settings → Accounts, so it is written for the page, not the API.
      `The label was not saved: ${parsed.error.issues[0]?.message ?? 'a label is text'}.`,
      400,
    );
  }
  const label = parsed.data;
  if (label.startsWith('?')) {
    throw new AccountError(
      'A label starting with "?" marks an account nobody named yet; pick another.',
      400,
    );
  }
  const row = db.prepare<[string], { id: string }>('SELECT id FROM account WHERE id = ?').get(id);
  if (!row) throw new AccountError(`No account ${id}; reload the account list.`, 404);
  if (labelTaken(db, label, id)) {
    throw new AccountError(
      `Another account is already labelled "${label}" (labels ignore case). Rename that one first.`,
      409,
    );
  }
  db.prepare(
    `UPDATE account SET label = ?, label_source = 'user', updated_at = ? WHERE id = ?`,
  ).run(label, now.toISOString(), id);
  return listAccounts(db).find((a) => a.id === id)!;
}

/**
 * How many turns the account may run at once, across hosts (the limit gate). Default 1 from seeding;
 * raise it only for a subscription that tolerates parallel turns.
 */
export function setMaxParallel(db: Db, id: string, input: unknown, now: Date): AccountView {
  const value =
    input && typeof input === 'object'
      ? (input as { maxParallel?: unknown }).maxParallel
      : undefined;
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > MAX_PARALLEL_LIMIT) {
    throw new AccountError(
      // Shown under the Turns at once field in Settings → Accounts.
      `Turns at once is a whole number from 1 to ${MAX_PARALLEL_LIMIT}.`,
      400,
    );
  }
  const changed = db
    .prepare('UPDATE account SET max_parallel = ?, updated_at = ? WHERE id = ?')
    .run(value, now.toISOString(), id).changes;
  if (changed !== 1) throw new AccountError(`No account ${id}; reload the account list.`, 404);
  return listAccounts(db).find((a) => a.id === id)!;
}

/**
 * Marks the account used or not used for new work (ADR 0024). One row per account key, so the flag holds on
 * every host that reports the account. Runs, scores and queued jobs already on the account are left alone.
 */
export function setAccountUsable(db: Db, id: string, input: unknown, now: Date): AccountView {
  const value =
    input && typeof input === 'object' ? (input as { usable?: unknown }).usable : undefined;
  if (typeof value !== 'boolean') {
    throw new AccountError('Send { "usable": true } or { "usable": false }.', 400);
  }
  const changed = db
    .prepare('UPDATE account SET usable = ?, updated_at = ? WHERE id = ?')
    .run(value ? 1 : 0, now.toISOString(), id).changes;
  if (changed !== 1) throw new AccountError(`No account ${id}; reload the account list.`, 404);
  return listAccounts(db).find((a) => a.id === id)!;
}

/** Why an account marked not used cannot take new work, for the launch dialog's problems and the panel. */
export function notUsedText(label: string): string {
  return `${label} is marked "not used" in Settings → Accounts`;
}

/**
 * The account a settings label names, for the launch check. Refuses an unknown label, a different spelling
 * and a placeholder, each with what to fix.
 */
export function accountForLabel(db: Db, label: string): { id: string; label: string } {
  const row = db
    .prepare<[string], AccountRow>(
      `SELECT id, label, label_source, kind, max_parallel, usable, created_at, updated_at FROM account
       WHERE label = ? COLLATE NOCASE`,
    )
    .get(label);
  if (!row) {
    throw new AccountError(
      `No account is labelled "${label}". Give the account that label, or fix "${label}" in the settings.`,
      422,
    );
  }
  if (row.label !== label) {
    throw new AccountError(
      `The account is labelled "${row.label}", not "${label}"; use the same spelling in the settings.`,
      422,
    );
  }
  if (row.label_source !== 'user') {
    throw new AccountError(
      `"${label}" is the placeholder the runner gave a new account; name the account before a setting uses it.`,
      422,
    );
  }
  return { id: row.id, label: row.label };
}
