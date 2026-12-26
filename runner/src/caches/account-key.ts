// The account key: one subscription can sit on several hosts under different instance
// ids, and limits belong to the account. The key is a SHA-256 over the cache's identity fields, computed on the
// host, so the email, workspace id or endpoint itself never leaves it. The hash is not salted per host: the same
// account must give the same key on every host. Someone who already guesses the email can confirm
// it against the key; that is accepted, because the key only reaches the user's own server.
import { createHash } from 'node:crypto';

const DOMAIN = 'artscii-account-v1';

export interface AuthFields {
  type?: string | undefined;
  email?: string | undefined;
  workspaceId?: string | undefined;
  endpoint?: string | undefined;
}

export interface AccountKey {
  key: string;
  /**
   * `identity`: from an email, workspace or endpoint, so it matches the same account on another host.
   * `instance`: the cache names no identity (Antigravity), so the key is scoped to this host's instance and
   * the user merges rows by hand if two of them are one account.
   */
  basis: 'identity' | 'instance';
}

function digest(parts: string[]): string {
  // A separator that never occurs in the parts, so ("ab", "c") and ("a", "bc") hash differently.
  return createHash('sha256')
    .update([DOMAIN, ...parts].join('\u0000'), 'utf8')
    .digest('hex');
}

export function accountKey(
  driver: string,
  auth: AuthFields,
  scope: { hostId: string; instanceId: string },
): AccountKey {
  const email = auth.email?.trim().toLowerCase();
  const workspace = auth.workspaceId?.trim();
  const endpoint = auth.endpoint?.trim().replace(/\/+$/, '').toLowerCase();
  if (email || workspace) {
    // Not auth.type: an upgrade from Pro to Max is still the same account.
    return { key: digest(['subscription', email ?? '', workspace ?? '']), basis: 'identity' };
  }
  if (endpoint) return { key: digest(['endpoint', endpoint]), basis: 'identity' };
  return {
    key: digest(['instance', scope.hostId, scope.instanceId, driver, auth.type ?? '']),
    basis: 'instance',
  };
}
