// Signed URLs for a judge job's inputs (ADR 0019). A runner fetches each staged file
// through `/api/runner/jobs/<job-id>/inputs/<name>?exp=...&sig=...` with its runner token in the header. Three
// things must hold before a byte goes out: the token's host owns the job (the runner routes' own check), the
// signature covers this job, this name and this expiry, and the name is one the job's payload lists. So a runner
// token can fetch only the inputs named in its own jobs, and only through the URLs those jobs were handed.
import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { isJudgeInputName, judgeInputPath } from '@artscii/shared/judges';

/** The URLs live as long as a judge turn may, plus the staging before it: they are fetched right after the claim. */
export const JUDGE_INPUT_URL_TTL_SECONDS = 15 * 60;

/** A key of its own, derived from the render URL key, so a judge input signature never verifies as a render URL. */
export function deriveJudgeInputKey(renderUrlKey: Buffer): Buffer {
  return Buffer.from(
    hkdfSync('sha256', renderUrlKey, Buffer.alloc(0), 'artscii judge input v1', 32),
  );
}

export type InputVerdict =
  { ok: true } | { ok: false; reason: 'malformed' | 'bad-signature' | 'expired' };

export interface JudgeInputSigner {
  /** The path and query of one input of one job. */
  sign(jobId: string, name: string, now?: number): string;
  verify(jobId: string, name: string, exp: unknown, sig: unknown, now?: number): InputVerdict;
}

export function createJudgeInputSigner(
  key: Buffer = randomBytes(32),
  ttlSeconds: number = JUDGE_INPUT_URL_TTL_SECONDS,
): JudgeInputSigner {
  if (key.length !== 32) throw new Error('The judge input key must be 32 bytes.');
  // Neither a job id (a ULID) nor an input name holds `:`, so the fields cannot run into each other.
  const mac = (jobId: string, name: string, exp: number) =>
    createHmac('sha256', key).update(`judge-input:v1:${jobId}:${name}:${exp}`).digest();

  return {
    sign(jobId, name, now = Date.now()) {
      if (!isJudgeInputName(name)) throw new Error(`Not a judge input name: ${name}`);
      const exp = Math.floor(now / 1000) + ttlSeconds;
      const sig = mac(jobId, name, exp).toString('base64url');
      return `${judgeInputPath(jobId, name)}?exp=${exp}&sig=${sig}`;
    },
    verify(jobId, name, exp, sig, now = Date.now()) {
      if (
        !isJudgeInputName(name) ||
        typeof exp !== 'string' ||
        typeof sig !== 'string' ||
        !/^\d{1,12}$/.test(exp) ||
        !/^[A-Za-z0-9_-]{43}$/.test(sig)
      ) {
        return { ok: false, reason: 'malformed' };
      }
      const expected = mac(jobId, name, Number(exp));
      const given = Buffer.from(sig, 'base64url');
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        return { ok: false, reason: 'bad-signature' };
      }
      const expMs = Number(exp) * 1000;
      if (expMs <= now || expMs > now + ttlSeconds * 1000) return { ok: false, reason: 'expired' };
      return { ok: true };
    },
  };
}

/** Splits `<path>?exp=..&sig=..` back into its parts, for the in-process runner that calls the service directly. */
export function parseInputUrl(
  url: string,
): { jobId: string; name: string; exp: string | null; sig: string | null } | null {
  const parsed = new URL(url, 'http://local');
  const m = /^\/api\/runner\/jobs\/([^/]+)\/inputs\/([^/]+)$/.exec(parsed.pathname);
  if (!m) return null;
  return {
    jobId: decodeURIComponent(m[1]!),
    name: decodeURIComponent(m[2]!),
    exp: parsed.searchParams.get('exp'),
    sig: parsed.searchParams.get('sig'),
  };
}
