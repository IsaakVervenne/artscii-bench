// The app image's HEALTHCHECK (deploy/docker/Dockerfile.app): exit 0 when the API answers its health route and the
// render listener answers at all, 1 otherwise. Both listen in this one process, so one of them alone is not enough.
// It reads the same environment as the server and asks over loopback, which the guard lets through either way.
import { RENDER_PROBE_PATH } from '@artscii/shared/auth';
import { HEALTH_PATH, isHealth } from '@artscii/shared/health';
import { loadConfig } from './config.ts';

const TIMEOUT_MS = 4000;

/** A listener bound to every address is asked on loopback; one bound to a single address is asked there. */
function local(host: string): string {
  if (host === '0.0.0.0' || host === '') return '127.0.0.1';
  if (host === '::') return '[::1]';
  return host.includes(':') ? `[${host}]` : host;
}

async function check(): Promise<string> {
  const config = loadConfig();
  const api = `http://${local(config.host)}:${config.port}${HEALTH_PATH}`;
  const res = await fetch(api, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok || !isHealth(body))
    throw new Error(`the API answered ${res.status} on ${HEALTH_PATH}`);
  const renderHost = local(process.env.RENDER_HOST?.trim() || config.host);
  const renderPort = process.env.RENDER_PORT?.trim() || '8788';
  // The probe the UI loads to test the render origin: an empty 204, no output involved.
  const probe = await fetch(`http://${renderHost}:${renderPort}${RENDER_PROBE_PATH}`, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!probe.ok)
    throw new Error(`the render listener answered ${probe.status} on ${RENDER_PROBE_PATH}`);
  return 'API and render listener answer';
}

try {
  console.log(`healthy: ${await check()}`);
  process.exit(0);
} catch (error) {
  console.log(`unhealthy: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
