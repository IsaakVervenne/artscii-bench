import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { RENDER_URL_KEY_BYTES } from './signing.ts';

/** Where the generated key lives. `DATA_DIR` is runtime data and never committed. */
export const RENDER_URL_KEY_FILE = 'render-url.key';

// 32 bytes as unpadded base64url is exactly 43 characters.
const KEY_TEXT = /^[A-Za-z0-9_-]{43}$/;
const GENERATE_HINT = `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"`;

function decodeKey(text: string, where: string): Buffer {
  const key = Buffer.from(text, 'base64url');
  if (!KEY_TEXT.test(text) || key.length !== RENDER_URL_KEY_BYTES) {
    throw new Error(
      `${where} must be ${RENDER_URL_KEY_BYTES} random bytes as unpadded base64url (43 characters). ` +
        `Generate one with: ${GENERATE_HINT}`,
    );
  }
  return key;
}

/**
 * The HMAC key for render URLs (ADR 0002): `RENDER_URL_KEY` when set, otherwise the key kept in
 * `DATA_DIR/render-url.key`, generated on first start. A new key only invalidates open links.
 */
export function loadRenderUrlKey(
  env: Record<string, string | undefined>,
  dataDir: string,
): { key: Buffer; source: 'env' | 'file' | 'generated' } {
  const fromEnv = env.RENDER_URL_KEY?.trim();
  if (fromEnv) return { key: decodeKey(fromEnv, 'RENDER_URL_KEY'), source: 'env' };

  const file = path.join(dataDir, RENDER_URL_KEY_FILE);
  mkdirSync(dataDir, { recursive: true });
  try {
    // `wx` fails if the file exists, so two servers starting at once cannot overwrite each other's key.
    writeFileSync(file, `${randomBytes(RENDER_URL_KEY_BYTES).toString('base64url')}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
    return { key: decodeKey(readFileSync(file, 'utf8').trim(), file), source: 'generated' };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return {
    key: decodeKey(readFileSync(file, 'utf8').trim(), `${file} (delete it to generate a new key)`),
    source: 'file',
  };
}
