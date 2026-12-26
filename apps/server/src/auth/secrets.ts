import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

// A token is `artscii_<id>_<secret>`: the id (a ULID) finds the row, and only the secret's SHA-256 is stored.
// The secret has 256 bits, so a plain hash is enough; a slow password hash would only make every request slow.
// The prefix lets a secret scanner and a reader of a log line recognise a leaked token.

export const TOKEN_PREFIX = 'artscii_';
const ID = '[0-9A-HJKMNP-TV-Z]{26}';
const SECRET = '[A-Za-z0-9_-]{43}';
const TOKEN_PATTERN = new RegExp(`^${TOKEN_PREFIX}(${ID})_(${SECRET})$`);
const SESSION_PATTERN = new RegExp(`^(${ID})\\.(${SECRET})$`);

export interface IdAndSecret {
  id: string;
  secret: string;
}

/** 32 random bytes, base64url: 43 characters. */
export function newSecret(): string {
  return randomBytes(32).toString('base64url');
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Compares the hash of a presented secret with a stored one in constant time. */
export function secretMatches(secret: string, storedSha256: string): boolean {
  const presented = Buffer.from(sha256Hex(secret), 'hex');
  const stored = Buffer.from(storedSha256, 'hex');
  return presented.length === stored.length && timingSafeEqual(presented, stored);
}

export function formatToken(id: string, secret: string): string {
  return `${TOKEN_PREFIX}${id}_${secret}`;
}

export function parseToken(raw: string): IdAndSecret | null {
  const match = TOKEN_PATTERN.exec(raw.trim());
  return match ? { id: match[1]!, secret: match[2]! } : null;
}

/** The session cookie's value: `<session id>.<secret>`, never a token. */
export function formatSession(id: string, secret: string): string {
  return `${id}.${secret}`;
}

export function parseSession(raw: string): IdAndSecret | null {
  const match = SESSION_PATTERN.exec(raw);
  return match ? { id: match[1]!, secret: match[2]! } : null;
}
