import { describe, expect, it } from 'vitest';
import { createJudgeInputSigner, deriveJudgeInputKey, parseInputUrl } from './inputs.ts';

const KEY = Buffer.alloc(32, 3);
const NOW = Date.parse('2026-12-02T12:00:00.000Z');

function parts(url: string) {
  const p = parseInputUrl(url)!;
  return { exp: p.exp, sig: p.sig };
}

describe('judge input URLs', () => {
  const signer = createJudgeInputSigner(KEY, 900);

  it('verify for their own job and name until they expire', () => {
    const url = signer.sign('01JJOBA', 'still-01s.png', NOW);
    expect(url).toMatch(
      /^\/api\/runner\/jobs\/01JJOBA\/inputs\/still-01s\.png\?exp=\d+&sig=[\w-]{43}$/,
    );
    const { exp, sig } = parts(url);
    expect(signer.verify('01JJOBA', 'still-01s.png', exp, sig, NOW)).toEqual({ ok: true });
    expect(signer.verify('01JJOBB', 'still-01s.png', exp, sig, NOW)).toEqual({
      ok: false,
      reason: 'bad-signature',
    });
    expect(signer.verify('01JJOBA', 'metrics.json', exp, sig, NOW)).toEqual({
      ok: false,
      reason: 'bad-signature',
    });
    expect(signer.verify('01JJOBA', 'still-01s.png', exp, sig, NOW + 901_000)).toEqual({
      ok: false,
      reason: 'expired',
    });
    // A stretched expiry breaks the signature.
    expect(signer.verify('01JJOBA', 'still-01s.png', String(Number(exp) + 60), sig, NOW).ok).toBe(
      false,
    );
  });

  it('do not verify under another key, nor sign a name that is not an input', () => {
    const url = signer.sign('01JJOBA', 'metrics.json', NOW);
    const { exp, sig } = parts(url);
    const other = createJudgeInputSigner(deriveJudgeInputKey(KEY), 900);
    expect(other.verify('01JJOBA', 'metrics.json', exp, sig, NOW).ok).toBe(false);
    expect(() => signer.sign('01JJOBA', '../artscii.sqlite', NOW)).toThrow(/Not a judge input/);
    expect(signer.verify('01JJOBA', 'index.html', exp, sig, NOW)).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });
});
