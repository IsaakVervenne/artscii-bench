// Accounts: one subscription or API key, found by the runner through a hashed key. The
// label is what settings name an account by (ADR 0009), so the user sets it; the runner only seeds a placeholder.
export const ACCOUNTS_PATH = '/api/accounts';

export function accountLabelPath(id: string): string {
  return `${ACCOUNTS_PATH}/${encodeURIComponent(id)}/label`;
}

/** `PUT { "maxParallel": n }`: how many turns the account may run at once, across all hosts. */
export function accountMaxParallelPath(id: string): string {
  return `${ACCOUNTS_PATH}/${encodeURIComponent(id)}/max-parallel`;
}

/**
 * `PUT { "usable": boolean }`: whether new launches and judge panels may use the account (ADR 0024). Runs
 * already made on it are untouched.
 */
export function accountUsablePath(id: string): string {
  return `${ACCOUNTS_PATH}/${encodeURIComponent(id)}/usable`;
}

export const MAX_PARALLEL_LIMIT = 10;

/** `seeded`: a placeholder the runner gave a new account. `user`: a label the user set. */
export const LABEL_SOURCES = ['seeded', 'user'] as const;
export type LabelSource = (typeof LABEL_SOURCES)[number];

/** What the API shows of an account. The key hash stays on the server: it is an identity, not a name. */
export interface AccountView {
  id: string;
  label: string;
  labelSource: LabelSource;
  kind: string;
  /** Turns the limit gate lets the account run at once, counted across hosts. */
  maxParallel: number;
  /**
   * False when the user marked the account "not used": the launch dialog offers none of its targets on any host,
   * and a judge panel skips it. True by default.
   */
  usable: boolean;
  /** Where the account was seen: `<host> / <provider instance>`, for telling placeholder rows apart. */
  seenAs: string[];
  createdAt: string;
  updatedAt: string;
}

export interface AccountErrorBody {
  error: string;
}
