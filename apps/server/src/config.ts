import path from 'node:path';
import { fileURLToPath } from 'node:url';

// npm runs workspace scripts with the workspace as cwd, so "./data" must not mean apps/server/data.
export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

export interface ServerConfig {
  dataDir: string;
  host: string;
  port: number;
}

type Env = Record<string, string | undefined>;

export function resolveDataDir(env: Env, repoRoot: string = REPO_ROOT): string {
  const raw = env.DATA_DIR?.trim();
  return path.resolve(repoRoot, raw ? raw : 'data');
}

export function loadConfig(env: Env = process.env): ServerConfig {
  const rawPort = env.PORT?.trim() || '8787';
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `PORT must be a whole number between 1 and 65535, got "${rawPort}". Fix it in .env.`,
    );
  }
  return {
    dataDir: resolveDataDir(env),
    // Loopback by default, where sign-in is off. Any other address turns sign-in on (ADR 0012).
    host: env.HOST?.trim() || '127.0.0.1',
    port,
  };
}
