import { createHmac, timingSafeEqual } from 'node:crypto';
import { isOutputId, isScoringHandle, RENDER_PATH_PREFIX } from '@artscii/shared/render';
import { SEED_PATTERN } from '@artscii/shared/scores';

/** ADR 0002: the HMAC-SHA256 key is 32 bytes. */
export const RENDER_URL_KEY_BYTES = 32;

/** ADR 0002: a render URL lives at most 15 minutes, and the listener refuses an `exp` further ahead. */
export const MAX_RENDER_URL_TTL_SECONDS = 15 * 60;

export type VerifyResult =
  { ok: true } | { ok: false; reason: 'malformed' | 'expired' | 'too-far-ahead' | 'bad-signature' };

export interface RenderSigner {
  /** Path and query for an output, valid for `ttlSeconds` from `now`. */
  sign(outputId: string, now?: number): { path: string; exp: number };
  verify(outputId: string, exp: unknown, sig: unknown, now?: number): VerifyResult;
  /**
   * Path and query for a scoring handle (ADR 0008): `/o/<handle>/?seed=...&exp=...&sig=...`, signed over
   * `v2:<seed>:<handle>:<exp>`. The output id appears nowhere in it.
   */
  signHandle(seed: string, handle: string, now?: number): { path: string; exp: number };
  verifyHandle(
    seed: unknown,
    handle: string,
    exp: unknown,
    sig: unknown,
    now?: number,
  ): VerifyResult;
}

export function createSigner(key: Buffer, ttlSeconds: number): RenderSigner {
  if (key.length !== RENDER_URL_KEY_BYTES) {
    throw new Error(`The render URL key must be ${RENDER_URL_KEY_BYTES} bytes.`);
  }
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_RENDER_URL_TTL_SECONDS) {
    throw new Error(
      `The render URL lifetime must be between 1 and ${MAX_RENDER_URL_TTL_SECONDS} seconds.`,
    );
  }

  const mac = (message: string): Buffer => createHmac('sha256', key).update(message).digest();
  // The id and the expiry are both signed, so a URL for one output cannot be stretched or pointed at
  // another. The `v1:` prefix lets a later scheme coexist with this one (ADR 0002); `v2:` is the scoring
  // handle scheme of ADR 0008, so a signature of one scheme never verifies under the other.
  const v1 = (outputId: string, exp: number) => `v1:${outputId}:${exp}`;
  // Neither a seed nor a handle can contain `:`, so the fields cannot run into each other.
  const v2 = (seed: string, handle: string, exp: number) => `v2:${seed}:${handle}:${exp}`;

  const expiryFor = (now: number) => Math.floor(now / 1000) + ttlSeconds;

  function check(message: string, exp: string, sig: string, now: number): VerifyResult {
    if (!/^\d{1,12}$/.test(exp) || !/^[A-Za-z0-9_-]{43}$/.test(sig)) {
      return { ok: false, reason: 'malformed' };
    }
    const expected = mac(message);
    const given = Buffer.from(sig, 'base64url');
    // Check the signature before the clock, so a forged URL never learns whether its expiry was plausible.
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return { ok: false, reason: 'bad-signature' };
    }
    const expMs = Number(exp) * 1000;
    if (expMs <= now) return { ok: false, reason: 'expired' };
    // A correctly signed link further ahead than this signer mints was made with a longer lifetime (an
    // older config, or a leaked key); the 15-minute ceiling is a security property, so refuse it.
    if (expMs > now + ttlSeconds * 1000) return { ok: false, reason: 'too-far-ahead' };
    return { ok: true };
  }

  return {
    sign(outputId, now = Date.now()) {
      if (!isOutputId(outputId)) throw new Error(`Not a valid output id: ${outputId}`);
      const exp = expiryFor(now);
      const sig = mac(v1(outputId, exp)).toString('base64url');
      return { path: `${RENDER_PATH_PREFIX}${outputId}/?exp=${exp}&sig=${sig}`, exp };
    },

    verify(outputId, exp, sig, now = Date.now()) {
      if (!isOutputId(outputId) || typeof exp !== 'string' || typeof sig !== 'string') {
        return { ok: false, reason: 'malformed' };
      }
      return check(v1(outputId, Number(exp)), exp, sig, now);
    },

    signHandle(seed, handle, now = Date.now()) {
      if (!SEED_PATTERN.test(seed)) throw new Error('Not a valid scoring seed.');
      if (!isScoringHandle(handle)) throw new Error('Not a valid scoring handle.');
      const exp = expiryFor(now);
      const sig = mac(v2(seed, handle, exp)).toString('base64url');
      return { path: `${RENDER_PATH_PREFIX}${handle}/?seed=${seed}&exp=${exp}&sig=${sig}`, exp };
    },

    verifyHandle(seed, handle, exp, sig, now = Date.now()) {
      if (
        typeof seed !== 'string' ||
        !SEED_PATTERN.test(seed) ||
        !isScoringHandle(handle) ||
        typeof exp !== 'string' ||
        typeof sig !== 'string'
      ) {
        return { ok: false, reason: 'malformed' };
      }
      return check(v2(seed, handle, Number(exp)), exp, sig, now);
    },
  };
}
