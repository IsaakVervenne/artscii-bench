import { createHmac, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createSigner, MAX_RENDER_URL_TTL_SECONDS } from './signing.ts';

const KEY = Buffer.alloc(32, 7);
const NOW = Date.UTC(2026, 10, 26, 12, 0, 0);

function query(path: string): { exp: string; sig: string } {
  const url = new URL(path, 'http://render.test');
  return { exp: url.searchParams.get('exp') ?? '', sig: url.searchParams.get('sig') ?? '' };
}

/** Signs like ADR 0002 says, independently of the code under test. */
function adrSignature(key: Buffer, outputId: string, exp: number): string {
  return createHmac('sha256', key).update(`v1:${outputId}:${exp}`).digest('base64url');
}

describe('createSigner', () => {
  const signer = createSigner(KEY, 600);

  it('mints /o/<id>/?exp=...&sig=... with the expiry ttl seconds ahead', () => {
    const { path, exp } = signer.sign('01JTESTOUTPUT', NOW);
    expect(path).toMatch(/^\/o\/01JTESTOUTPUT\/\?exp=\d+&sig=[A-Za-z0-9_-]{43}$/);
    expect(exp).toBe(NOW / 1000 + 600);
  });

  it('signs the string v1:<output-id>:<exp> of ADR 0002', () => {
    const { path, exp } = signer.sign('abc', NOW);
    expect(query(path).sig).toBe(adrSignature(KEY, 'abc', exp));
  });

  it('accepts its own URL until it expires', () => {
    const { exp, sig } = query(signer.sign('abc', NOW).path);
    expect(signer.verify('abc', exp, sig, NOW)).toEqual({ ok: true });
    expect(signer.verify('abc', exp, sig, NOW + 599_000)).toEqual({ ok: true });
    expect(signer.verify('abc', exp, sig, NOW + 600_000)).toEqual({ ok: false, reason: 'expired' });
  });

  it('refuses a signature moved to another output or a stretched expiry', () => {
    const { exp, sig } = query(signer.sign('abc', NOW).path);
    expect(signer.verify('abd', exp, sig, NOW).ok).toBe(false);
    expect(signer.verify('abc', String(Number(exp) + 3600), sig, NOW)).toEqual({
      ok: false,
      reason: 'bad-signature',
    });
  });

  it('refuses a correctly signed exp further ahead than the lifetime', () => {
    // A key that leaked, or a link minted under a longer lifetime, must not buy a long-lived URL.
    for (const ahead of [601, 3600, 86_400 * 365]) {
      const exp = NOW / 1000 + ahead;
      expect(
        signer.verify('abc', String(exp), adrSignature(KEY, 'abc', exp), NOW),
        `${ahead}`,
      ).toEqual({ ok: false, reason: 'too-far-ahead' });
    }
    const edge = NOW / 1000 + 600;
    expect(signer.verify('abc', String(edge), adrSignature(KEY, 'abc', edge), NOW)).toEqual({
      ok: true,
    });
  });

  it('caps the lifetime at 15 minutes', () => {
    expect(MAX_RENDER_URL_TTL_SECONDS).toBe(900);
    const longest = createSigner(KEY, 900);
    const { exp, sig } = query(longest.sign('abc', NOW).path);
    expect(Number(exp) - NOW / 1000).toBe(900);
    expect(longest.verify('abc', exp, sig, NOW)).toEqual({ ok: true });
    const far = NOW / 1000 + 901;
    expect(longest.verify('abc', String(far), adrSignature(KEY, 'abc', far), NOW)).toEqual({
      ok: false,
      reason: 'too-far-ahead',
    });
    expect(() => createSigner(KEY, 901)).toThrow(/between 1 and 900/);
    expect(() => createSigner(KEY, 0)).toThrow(/between 1 and 900/);
  });

  it('refuses a URL signed with another key', () => {
    const other = createSigner(randomBytes(32), 600);
    const { exp, sig } = query(other.sign('abc', NOW).path);
    expect(signer.verify('abc', exp, sig, NOW)).toEqual({ ok: false, reason: 'bad-signature' });
  });

  it('refuses missing, repeated or malformed parameters', () => {
    const { exp, sig } = query(signer.sign('abc', NOW).path);
    expect(signer.verify('abc', undefined, sig, NOW).ok).toBe(false);
    expect(signer.verify('abc', exp, undefined, NOW).ok).toBe(false);
    expect(signer.verify('abc', [exp, exp], sig, NOW).ok).toBe(false);
    expect(signer.verify('abc', `${exp}.5`, sig, NOW).ok).toBe(false);
    expect(signer.verify('abc', exp, `${sig}=`, NOW).ok).toBe(false);
    expect(signer.verify('../etc', exp, sig, NOW).ok).toBe(false);
  });

  it('refuses a key that is not 32 bytes and an invalid id', () => {
    expect(() => createSigner(Buffer.alloc(16), 600)).toThrow(/32 bytes/);
    expect(() => signer.sign('a/b', NOW)).toThrow(/output id/);
  });
});

describe('createSigner: scoring handles (ADR 0008)', () => {
  const signer = createSigner(KEY, 600);
  const HANDLE = 'AbCdEfGhIjKlMnOpQrSt_-';

  it('mints /o/<handle>/?seed=...&exp=...&sig=... signed over v2:<seed>:<handle>:<exp>', () => {
    const { path, exp } = signer.signHandle('seed1', HANDLE, NOW);
    expect(path).toBe(
      `/o/${HANDLE}/?seed=seed1&exp=${exp}&sig=` +
        createHmac('sha256', KEY).update(`v2:seed1:${HANDLE}:${exp}`).digest('base64url'),
    );
    const { sig } = query(path);
    expect(signer.verifyHandle('seed1', HANDLE, String(exp), sig, NOW)).toEqual({ ok: true });
  });

  it('keeps the two schemes apart and binds the seed', () => {
    const { exp, sig } = query(signer.signHandle('seed1', HANDLE, NOW).path);
    expect(signer.verify(HANDLE, exp, sig, NOW).ok).toBe(false);
    expect(signer.verifyHandle('seed2', HANDLE, exp, sig, NOW).ok).toBe(false);
    const v1 = query(signer.sign(HANDLE, NOW).path);
    expect(signer.verifyHandle('seed1', HANDLE, v1.exp, v1.sig, NOW).ok).toBe(false);
  });

  it('keeps the expiry checks and the lifetime ceiling', () => {
    const { exp, sig } = query(signer.signHandle('seed1', HANDLE, NOW).path);
    expect(signer.verifyHandle('seed1', HANDLE, exp, sig, NOW + 600_000)).toEqual({
      ok: false,
      reason: 'expired',
    });
    const far = NOW / 1000 + 601;
    const farSig = createHmac('sha256', KEY)
      .update(`v2:seed1:${HANDLE}:${far}`)
      .digest('base64url');
    expect(signer.verifyHandle('seed1', HANDLE, String(far), farSig, NOW)).toEqual({
      ok: false,
      reason: 'too-far-ahead',
    });
  });

  it('refuses malformed seeds and handles, and will not mint them', () => {
    const { exp, sig } = query(signer.signHandle('seed1', HANDLE, NOW).path);
    for (const [seed, handle] of [
      [undefined, HANDLE],
      [['seed1'], HANDLE],
      ['a:b', HANDLE],
      ['seed1', `${HANDLE}x`],
      ['seed1', '01JTESTOUTPUT'],
    ] as const) {
      expect(signer.verifyHandle(seed, handle, exp, sig, NOW)).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
    expect(() => signer.signHandle('a:b', HANDLE, NOW)).toThrow();
    expect(() => signer.signHandle('seed1', '01JTESTOUTPUT', NOW)).toThrow();
  });
});
