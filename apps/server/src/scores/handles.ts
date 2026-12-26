import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { isScoringHandle } from '@artscii/shared/render';
import { SEED_PATTERN } from '@artscii/shared/scores';
import type { Db } from '../db/database.ts';
import type { HandleResolver } from '../render/resolver.ts';
import { scorableOutputIds } from './queries.ts';

/** 16 bytes as unpadded base64url: the 22 characters of SCORING_HANDLE_PATTERN. */
const HANDLE_BYTES = 16;

/**
 * The handle key is derived from the render URL key (ADR 0008), so there is no second secret to keep or
 * rotate. HKDF with its own label keeps the two uses apart: a handle is never a valid render signature.
 */
export function deriveHandleKey(renderUrlKey: Buffer): Buffer {
  return Buffer.from(
    hkdfSync('sha256', renderUrlKey, Buffer.alloc(0), 'artscii scoring handle v1', 32),
  );
}

export interface ScoringHandles extends HandleResolver {
  /** The handle of an output in the session `seed`. */
  handleFor(seed: string, outputId: string): string;
  /** The output behind a handle, if the handle belongs to this seed and the output is still scorable. */
  resolve(seed: string, handle: string): string | undefined;
}

/**
 * Stateless handles: an HMAC of seed and output id. Resolving one recomputes the handles of the scorable
 * outputs and compares, which costs one HMAC per output; a personal benchmark has thousands at most.
 * Nothing is stored, so a handle survives a restart and a new render key retires every handle at once.
 */
export function createScoringHandles(db: Db, key: Buffer): ScoringHandles {
  const mac = (seed: string, outputId: string): Buffer =>
    createHmac('sha256', key).update(`h1:${seed}:${outputId}`).digest().subarray(0, HANDLE_BYTES);

  return {
    handleFor(seed, outputId) {
      return mac(seed, outputId).toString('base64url');
    },

    resolve(seed, handle) {
      if (!SEED_PATTERN.test(seed) || !isScoringHandle(handle)) return undefined;
      const given = Buffer.from(handle, 'base64url');
      if (given.length !== HANDLE_BYTES) return undefined;
      let found: string | undefined;
      for (const id of scorableOutputIds(db)) {
        // No early exit, so the time taken does not tell how far down the list the output sits.
        if (timingSafeEqual(mac(seed, id), given)) found ??= id;
      }
      return found;
    },
  };
}
