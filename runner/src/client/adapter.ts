// Builds a host's T3CliAdapter from the runner config, the same for the in-process runner (apps/server/src/
// launcher/t3cli.ts) and the standalone one (../main.ts).
import { createStateDbReader } from '../statedb/reader.ts';
import { stateDbPath } from '../statedb/schema.ts';
import { createT3CliAdapter, type T3CliAdapter } from '../t3cli/adapter.ts';
import { createT3Cli } from '../t3cli/cli.ts';
import { loadRunnerConfig, type RunnerConfig } from '../t3cli/config.ts';
import { collectManualAnswer } from '../t3cli/fenced.ts';
import { createMcpClient, loadMcpCredential, type T3Mcp } from '../t3cli/mcp.ts';
import { prepareRunnerRoot } from '../t3cli/runner-root.ts';

/** Builds the adapter from the runner config. `/mcp` only when enabled and the sign-in left a credential. */
export function buildT3CliAdapter(config: RunnerConfig = loadRunnerConfig()): {
  adapter: T3CliAdapter;
  mcpProblem: string | null;
} {
  const root = prepareRunnerRoot(config.runnerRoot);
  let mcp: T3Mcp | null = null;
  let mcpProblem: string | null = null;
  if (!config.mcpEnabled) {
    mcpProblem =
      'ARTSCII_T3_MCP is off, so the runner cannot stop or archive T3 threads (see docs/t3-runner.md)';
  } else {
    const credential = loadMcpCredential(config.mcpCredentialFile);
    if (credential) mcp = createMcpClient({ credential });
    else {
      mcpProblem = `ARTSCII_T3_MCP is on but ${config.mcpCredentialFile} does not exist; run the /mcp sign-in (docs/t3-runner.md)`;
    }
  }
  const adapter = createT3CliAdapter({
    hostId: config.hostId,
    cli: createT3Cli({ command: config.cliPath, baseDir: config.baseDir }),
    root,
    t3Home: config.t3Home,
    mcp,
    ...(mcpProblem ? { mcpUnavailable: mcpProblem } : {}),
    fenced: collectManualAnswer,
    // Read-only, behind a schema check; without it only wall time and limits are stored.
    stateDb: createStateDbReader({ file: stateDbPath(config.t3Home) }),
  });
  return { adapter, mcpProblem };
}
