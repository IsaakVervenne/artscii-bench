import { describe, expect, it } from 'vitest';
import { isLoopbackName, loadClientConfig, parseServerUrl, readToken } from './config.ts';

const SECRET = 'S3cr3t_-'.repeat(5) + 'abc';
const TOKEN = `artscii_01JT0KEN0000000000000000AB_${SECRET}`;

describe('parseServerUrl', () => {
  it('takes an https origin, or plain http on this machine only', () => {
    expect(parseServerUrl('https://artscii.tail.test/')).toBe('https://artscii.tail.test');
    expect(parseServerUrl(' http://127.0.0.1:8787 ')).toBe('http://127.0.0.1:8787');
    expect(parseServerUrl('http://localhost:8787')).toBe('http://localhost:8787');
    expect(parseServerUrl('http://[::1]:8787')).toBe('http://[::1]:8787');
    expect(() => parseServerUrl('http://artscii.tail.test')).toThrow(/https/);
    expect(() => parseServerUrl('http://192.168.1.10:8787')).toThrow(/https/);
  });

  it('refuses a missing value, a non-URL, a path, a query or credentials', () => {
    expect(() => parseServerUrl(undefined)).toThrow(/not set/);
    expect(() => parseServerUrl('  ')).toThrow(/not set/);
    expect(() => parseServerUrl('artscii')).toThrow(/not a URL/);
    expect(() => parseServerUrl('https://artscii.tail.test/api')).toThrow(/origin only/);
    expect(() => parseServerUrl('https://artscii.tail.test/?token=x')).toThrow(/origin only/);
    expect(() => parseServerUrl('https://u:p@artscii.tail.test')).toThrow(/origin only/);
  });

  it('knows loopback names', () => {
    expect(isLoopbackName('127.0.0.2')).toBe(true);
    expect(isLoopbackName('[::1]')).toBe(true);
    expect(isLoopbackName('LOCALHOST')).toBe(true);
    expect(isLoopbackName('10.0.0.1')).toBe(false);
    expect(isLoopbackName('localhost.evil.test')).toBe(false);
  });
});

describe('readToken', () => {
  it('prefers the token file over the variable, and trims it', () => {
    const read = (file: string) => (file === '/etc/artscii/token' ? `${TOKEN}\n` : '');
    expect(
      readToken(
        { ARTSCII_RUNNER_TOKEN_FILE: '/etc/artscii/token', ARTSCII_RUNNER_TOKEN: 'other' },
        read,
      ),
    ).toBe(TOKEN);
    expect(readToken({ ARTSCII_RUNNER_TOKEN: ` ${TOKEN} ` })).toBe(TOKEN);
  });

  it('names the source of a bad token, never its value', () => {
    const bad = TOKEN.slice(0, -1);
    const fromVar = () => readToken({ ARTSCII_RUNNER_TOKEN: bad });
    expect(fromVar).toThrow(/ARTSCII_RUNNER_TOKEN is not an ArtSCII token/);
    expect(fromVar).not.toThrow(new RegExp(SECRET.slice(0, 20)));
    const fromFile = () => readToken({ ARTSCII_RUNNER_TOKEN_FILE: '/t' }, () => bad);
    expect(fromFile).toThrow(/ARTSCII_RUNNER_TOKEN_FILE is not an ArtSCII token/);
    expect(fromFile).not.toThrow(new RegExp(SECRET.slice(0, 20)));
  });

  it('says what to do when there is no token or the file cannot be read', () => {
    expect(() => readToken({})).toThrow(/No runner token: make one in Settings/);
    const missing = () =>
      readToken({ ARTSCII_RUNNER_TOKEN_FILE: '/nope' }, () => {
        throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
      });
    expect(missing).toThrow('ARTSCII_RUNNER_TOKEN_FILE /nope could not be read (ENOENT).');
  });
});

describe('loadClientConfig', () => {
  const env = { ARTSCII_SERVER_URL: 'https://artscii.tail.test', ARTSCII_RUNNER_TOKEN: TOKEN };

  it('makes a worker id of the host and the machine that the claim schema accepts', () => {
    const config = loadClientConfig(env, 'studio');
    expect(config.workerId).toMatch(/^runner:studio:[A-Za-z0-9.-]+:[0-9a-f]{6}$/);
    expect(config.workerId.length).toBeLessThanOrEqual(100);
    expect(config.pollMs).toBeUndefined();
    expect(loadClientConfig(env, 'studio').workerId).not.toBe(config.workerId);
  });

  it('takes a poll interval of at least 100 ms', () => {
    expect(loadClientConfig({ ...env, ARTSCII_RUNNER_POLL_MS: '200' }, 'h').pollMs).toBe(200);
    expect(() => loadClientConfig({ ...env, ARTSCII_RUNNER_POLL_MS: '50' }, 'h')).toThrow(
      /at least 100/,
    );
    expect(() => loadClientConfig({ ...env, ARTSCII_RUNNER_POLL_MS: 'fast' }, 'h')).toThrow(
      /whole number/,
    );
  });
});
