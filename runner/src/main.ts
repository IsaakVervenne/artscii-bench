// The standalone artscii-runner (ADR 0013): `node runner/src/main.ts` on a T3 host, as the T3 user, started
// by the user service (deploy/runner/). It connects out to the server with its runner token, claims this host's
// jobs by long poll and drives them through the local `t3` CLI. Nothing here listens on a port, and no T3
// credential or cache file leaves the host: only the whitelisted fields of @artscii/shared/runner do.
import { buildT3CliAdapter } from './client/adapter.ts';
import { loadClientConfig } from './client/config.ts';
import { createHttpRunnerServer, RunnerHttpError } from './client/http.ts';
import { jsonLog } from './client/log.ts';
import { createRunnerLoop } from './client/loop.ts';
import { loadRunnerConfig } from './t3cli/config.ts';

/** The token names another host than this runner's: a restart does not fix that. */
class WrongHostError extends Error {}

/** A refused token or a wrong host: restarting the runner cannot help, so the service must not try (exit 2). */
const isLasting = (err: unknown): boolean =>
  err instanceof WrongHostError || (err instanceof RunnerHttpError && err.status === 401);

function exitWith(err: unknown): never {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`artscii-runner: ${message}\n`);
  // 2 for what a restart does not fix; 1 for the rest (the server not up yet, say), which systemd restarts.
  process.exit(isLasting(err) ? 2 : 1);
}

async function main(): Promise<void> {
  const log = jsonLog();
  const runnerConfig = loadRunnerConfig(process.env);
  const client = loadClientConfig(process.env, runnerConfig.hostId);
  const { adapter, mcpProblem } = buildT3CliAdapter(runnerConfig);
  const server = createHttpRunnerServer({ serverUrl: client.serverUrl, token: client.token });

  // First, which host the token stands for. A runner whose own host id differs would drive another host's jobs
  // with this machine's T3, so it stops before it reports or claims anything.
  const hello = await server.whoami();
  if (hello.hostId !== adapter.hostId) {
    throw new WrongHostError(
      `The runner token is for host "${hello.hostId}", but this runner is host "${adapter.hostId}" ` +
        "(ARTSCII_RUNNER_HOST_ID, else the machine name). Set ARTSCII_RUNNER_HOST_ID to the token's host, or make a " +
        'token for this host in Settings.',
    );
  }
  if (mcpProblem) log.warn({ hostId: adapter.hostId }, mcpProblem);

  const loop = createRunnerLoop({
    server,
    adapter,
    workerId: client.workerId,
    log,
    claimWaitMs: client.claimWaitMs,
    slots: runnerConfig.slots,
    // A token revoked while the runner works: stop at once instead of asking every 30 s.
    isFatal: isLasting,
    onFatal: exitWith,
    ...(client.pollMs === undefined ? {} : { pollMs: client.pollMs }),
  });
  // Jobs held at exit, one per busy slot, go back to the queue when their leases run out; the next claim finds each
  // thread again.
  const stop = (signal: string) => {
    log.info({ signal }, 'runner stopping');
    loop.stop();
    process.exit(0);
  };
  process.once('SIGINT', () => stop('SIGINT'));
  process.once('SIGTERM', () => stop('SIGTERM'));
  log.info(
    {
      hostId: adapter.hostId,
      server: client.serverUrl,
      workerId: client.workerId,
      slots: loop.slots,
    },
    'runner started',
  );
  loop.start();
}

main().catch(exitWith);
