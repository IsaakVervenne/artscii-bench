// `npm run mcp-signin -w @artscii/runner`: the one-time `/mcp` sign-in on this host (ADR 0001). The user runs it
// with T3 Code open, opens the printed URL in a browser where T3 is signed in, and approves. Then set
// ARTSCII_T3_MCP=1 in .env so the runner interrupts and archives run threads.
import { loadRunnerConfig } from './config.ts';
import { readServerOrigin } from './mcp.ts';
import { signInToMcp } from './mcp-signin.ts';

const config = loadRunnerConfig();
const origin = readServerOrigin(config.t3Home);
if (!origin) {
  console.error(
    `No running T3 server found under ${config.t3Home}. Open T3 Code, then run this again.`,
  );
  process.exit(1);
}

console.log(`Signing the ArtSCII runner in to ${origin}/mcp.`);
const credential = await signInToMcp({
  serverOrigin: origin,
  credentialFile: config.mcpCredentialFile,
  showUrl: (url) => {
    console.log(
      '\nOpen this URL in a browser where T3 Code is signed in, and approve the request:\n',
    );
    console.log(url);
    console.log('\nWaiting for the approval (10 minutes at most)...');
  },
});
console.log(
  `\nSigned in. The credential is in ${config.mcpCredentialFile}` +
    (credential.expiresAt ? ` and expires at ${credential.expiresAt}` : '') +
    '.\nSet ARTSCII_T3_MCP=1 in .env and restart the server.',
);
