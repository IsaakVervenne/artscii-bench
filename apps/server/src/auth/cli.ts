// `npm run auth -- <command>`: makes, lists and revokes tokens in DATA_DIR's database (ADR 0012). The first UI
// token has to come from here, since the UI that could make one needs a sign-in. A secret is printed once, to
// stdout, and is never stored or logged.
import { parseArgs } from 'node:util';
import { HOST_ID_PATTERN, createTokenRequestSchema, type TokenView } from '@artscii/shared/auth';
import { loadConfig } from '../config.ts';
import { openDatabase } from '../db/database.ts';
import { runMigrations } from '../db/migrate.ts';
import { createAuthStore } from './store.ts';

const USAGE = `Usage: npm run auth -- <command>

  create ui --label <name>                 a sign-in token for a browser (phone, laptop)
  create runner --host <host-id> [--label]  a token for the artscii-runner on one T3 host
  create capture [--label <name>]          a token for the capture worker
  list                                     every token, without secrets
  revoke <token-id>                        one token; a UI token's sessions end with it
  revoke-host <host-id>                    every runner token of one host

Uses DATA_DIR from .env, like the server.`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function row(t: TokenView): string {
  const state = t.revokedAt ? `revoked ${t.revokedAt}` : `last used ${t.lastUsedAt ?? 'never'}`;
  return [t.id, t.kind.padEnd(7), (t.hostId ?? '-').padEnd(14), t.label, `(${state})`].join('  ');
}

const { positionals, values } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: { label: { type: 'string' }, host: { type: 'string' } },
});
const [command, arg] = positionals;
if (!command) fail(USAGE);

const db = openDatabase(loadConfig().dataDir);
try {
  runMigrations(db);
  const store = createAuthStore({ db });
  switch (command) {
    case 'create': {
      const label = values.label ?? (arg === 'runner' ? values.host : arg);
      const parsed = createTokenRequestSchema.safeParse({
        kind: arg,
        label,
        ...(arg === 'runner' ? { hostId: values.host } : {}),
      });
      if (!parsed.success) fail(`${parsed.error.issues[0]?.message ?? 'invalid'}\n\n${USAGE}`);
      const result = store.createToken(parsed.data);
      if (!result.ok) fail(result.error);
      console.error(`Made ${row(result.token)}. The secret below is shown once; store it now:`);
      console.log(result.secret);
      break;
    }
    case 'list':
      for (const t of store.listTokens()) console.log(row(t));
      break;
    case 'revoke':
      if (!arg) fail(USAGE);
      if (!store.revokeToken(arg)) fail(`No live token ${arg}. See \`npm run auth -- list\`.`);
      console.log(`Revoked ${arg}.`);
      break;
    case 'revoke-host':
      if (!arg || !HOST_ID_PATTERN.test(arg)) fail(USAGE);
      console.log(`Revoked ${store.revokeHost(arg)} runner token(s) of ${arg}.`);
      break;
    default:
      fail(USAGE);
  }
} finally {
  db.close();
}
