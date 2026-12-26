import { ulid } from 'ulid';
import type { CreateTokenRequest, TokenKind, TokenView } from '@artscii/shared/auth';
import type { Db } from '../db/database.ts';
import {
  formatSession,
  formatToken,
  newSecret,
  parseSession,
  parseToken,
  secretMatches,
  sha256Hex,
} from './secrets.ts';

/** A UI session lasts 30 days from sign-in; signing out or revoking its token ends it earlier. */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** `last_used_at` is written at most once a minute per token, so a runner's polling is not a write per request. */
const TOUCH_EVERY_MS = 60_000;

interface TokenRow {
  id: string;
  kind: TokenKind;
  host_id: string | null;
  label: string;
  secret_sha256: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

/** What a verified token may act as. */
export interface TokenIdentity {
  tokenId: string;
  kind: TokenKind;
  /** Set for runner tokens only. */
  hostId: string | null;
}

export interface SessionIdentity {
  sessionId: string;
  tokenId: string;
}

export type CreateTokenResult =
  { ok: true; token: TokenView; secret: string } | { ok: false; error: string };

export interface AuthStore {
  createToken(request: CreateTokenRequest): CreateTokenResult;
  /** The token's identity when it parses, exists, has this kind and is not revoked; null otherwise. */
  verifyToken(raw: string, kind: TokenKind): TokenIdentity | null;
  listTokens(): TokenView[];
  /** Revokes one token and ends its sessions. False when there is no such live token. */
  revokeToken(tokenId: string): boolean;
  /** Revokes every live runner token of a host; returns how many. */
  revokeHost(hostId: string): number;
  createSession(tokenId: string): { cookieValue: string; expiresAt: Date };
  verifySession(cookieValue: string): SessionIdentity | null;
  deleteSession(cookieValue: string): void;
}

function view(row: TokenRow): TokenView {
  return {
    id: row.id,
    kind: row.kind,
    hostId: row.host_id,
    label: row.label,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
  };
}

export function createAuthStore(options: { db: Db; now?: () => Date }): AuthStore {
  const { db } = options;
  const now = options.now ?? (() => new Date());

  const insertToken = db.prepare(
    `INSERT INTO auth_token (id, kind, host_id, label, secret_sha256, created_at)
     VALUES (@id, @kind, @hostId, @label, @hash, @at)`,
  );
  const tokenById = db.prepare<[string], TokenRow>('SELECT * FROM auth_token WHERE id = ?');
  const allTokens = db.prepare<[], TokenRow>(
    'SELECT * FROM auth_token ORDER BY revoked_at IS NOT NULL, kind, host_id, created_at, id',
  );
  const touch = db.prepare(
    `UPDATE auth_token SET last_used_at = @at
     WHERE id = @id AND (last_used_at IS NULL OR last_used_at < @before)`,
  );
  const revoke = db.prepare(
    'UPDATE auth_token SET revoked_at = @at WHERE id = @id AND revoked_at IS NULL',
  );
  const revokeForHost = db.prepare<{ hostId: string; at: string }, { id: string }>(
    `UPDATE auth_token SET revoked_at = @at
     WHERE kind = 'runner' AND host_id = @hostId AND revoked_at IS NULL
     RETURNING id`,
  );
  const endSessionsOf = db.prepare('DELETE FROM auth_session WHERE token_id = ?');
  const hostKind = db.prepare<[string], { kind: string }>('SELECT kind FROM host WHERE id = ?');
  // A runner token can be made before its runner ever reported, so settings can name the host.
  const ensureHost = db.prepare(
    `INSERT INTO host (id, name, kind, created_at) VALUES (@id, @id, 't3', @at)
     ON CONFLICT (id) DO NOTHING`,
  );
  const insertSession = db.prepare(
    `INSERT INTO auth_session (id, token_id, secret_sha256, created_at, expires_at)
     VALUES (@id, @tokenId, @hash, @at, @expires)`,
  );
  // The session's token must still be a live UI token: revoking it ends the session on the next request.
  const sessionById = db.prepare<
    [string],
    { id: string; token_id: string; secret_sha256: string; expires_at: string }
  >(
    `SELECT s.id, s.token_id, s.secret_sha256, s.expires_at
     FROM auth_session s JOIN auth_token t ON t.id = s.token_id
     WHERE s.id = ? AND t.kind = 'ui' AND t.revoked_at IS NULL`,
  );
  const deleteSessionById = db.prepare('DELETE FROM auth_session WHERE id = ?');
  const deleteExpired = db.prepare('DELETE FROM auth_session WHERE expires_at <= ?');

  return {
    createToken(request) {
      const at = now().toISOString();
      const hostId = request.kind === 'runner' ? request.hostId : null;
      const create = db.transaction((): CreateTokenResult => {
        if (hostId !== null) {
          const kind = hostKind.get(hostId)?.kind;
          if (kind !== undefined && kind !== 't3') {
            return {
              ok: false,
              error: `Host ${hostId} is a ${kind} host and runs no runner. Name a T3 host such as studio.`,
            };
          }
          ensureHost.run({ id: hostId, at });
        }
        const id = ulid();
        const secret = newSecret();
        insertToken.run({
          id,
          kind: request.kind,
          hostId,
          label: request.label,
          hash: sha256Hex(secret),
          at,
        });
        return { ok: true, token: view(tokenById.get(id)!), secret: formatToken(id, secret) };
      });
      return create();
    },

    verifyToken(raw, kind) {
      const parsed = parseToken(raw);
      if (!parsed) return null;
      const row = tokenById.get(parsed.id);
      // The hash is compared even for a row of the wrong kind, so the answer takes the same time.
      if (!row || !secretMatches(parsed.secret, row.secret_sha256)) return null;
      if (row.kind !== kind || row.revoked_at !== null) return null;
      const at = now();
      touch.run({
        id: row.id,
        at: at.toISOString(),
        before: new Date(+at - TOUCH_EVERY_MS).toISOString(),
      });
      return { tokenId: row.id, kind: row.kind, hostId: row.host_id };
    },

    listTokens: () => allTokens.all().map(view),

    revokeToken(tokenId) {
      return db.transaction(() => {
        const changed = revoke.run({ id: tokenId, at: now().toISOString() }).changes > 0;
        endSessionsOf.run(tokenId);
        return changed;
      })();
    },

    revokeHost(hostId) {
      return revokeForHost.all({ hostId, at: now().toISOString() }).length;
    },

    createSession(tokenId) {
      const at = now();
      const expiresAt = new Date(+at + SESSION_TTL_MS);
      const id = ulid();
      const secret = newSecret();
      deleteExpired.run(at.toISOString());
      insertSession.run({
        id,
        tokenId,
        hash: sha256Hex(secret),
        at: at.toISOString(),
        expires: expiresAt.toISOString(),
      });
      return { cookieValue: formatSession(id, secret), expiresAt };
    },

    verifySession(cookieValue) {
      const parsed = parseSession(cookieValue);
      if (!parsed) return null;
      const row = sessionById.get(parsed.id);
      if (!row || !secretMatches(parsed.secret, row.secret_sha256)) return null;
      if (row.expires_at <= now().toISOString()) return null;
      return { sessionId: row.id, tokenId: row.token_id };
    },

    deleteSession(cookieValue) {
      const parsed = parseSession(cookieValue);
      if (!parsed) return;
      const row = sessionById.get(parsed.id);
      // Only the holder of the secret can end a session; an id alone does nothing.
      if (row && secretMatches(parsed.secret, row.secret_sha256)) deleteSessionById.run(row.id);
    },
  };
}
