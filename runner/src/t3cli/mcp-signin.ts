// The one-time `/mcp` sign-in (ADR 0001): MCP OAuth with PKCE against the local T3 server, approved by the user in
// a browser where T3 is signed in. T3 publishes the endpoints (checked 2026-11-27):
//   /.well-known/oauth-protected-resource/mcp   resource and authorization server
//   /.well-known/oauth-authorization-server     authorize, token and register endpoints; S256 only, no client
//                                               secret, grant type authorization_code only (no refresh)
// The runner registers itself as a client, listens on a loopback port for the redirect, swaps the code for a
// token and writes it to <runner root>/config/mcp-credential.json, readable only by this user.
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import type { McpCredential } from './mcp.ts';

export const MCP_SCOPES = 'orchestration:read orchestration:operate';
const SIGNIN_TIMEOUT_MS = 10 * 60 * 1000;

type Fetch = typeof fetch;

export interface SignInOptions {
  /** The T3 server origin, such as `http://127.0.0.1:3773`. */
  serverOrigin: string;
  credentialFile: string;
  /** Shows the URL the user opens to approve the sign-in. */
  showUrl: (url: string) => void;
  fetch?: Fetch;
  now?: () => Date;
  timeoutMs?: number;
}

const b64url = (buf: Buffer) => buf.toString('base64url');

async function getJson<T>(doFetch: Fetch, url: string): Promise<T> {
  const res = await doFetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`GET ${url} answered HTTP ${res.status}.`);
  return (await res.json()) as T;
}

export async function signInToMcp(options: SignInOptions): Promise<McpCredential> {
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? (() => new Date());
  const origin = options.serverOrigin.replace(/\/+$/, '');

  const resource = await getJson<{ resource: string; authorization_servers: string[] }>(
    doFetch,
    `${origin}/.well-known/oauth-protected-resource/mcp`,
  );
  const issuer = resource.authorization_servers[0];
  if (!issuer) throw new Error('T3 names no authorization server for /mcp.');
  const meta = await getJson<{
    issuer: string;
    authorization_endpoint: string;
    token_endpoint: string;
    registration_endpoint?: string;
    code_challenge_methods_supported?: string[];
  }>(doFetch, `${issuer.replace(/\/+$/, '')}/.well-known/oauth-authorization-server`);
  if (!meta.registration_endpoint) throw new Error('T3 offers no client registration for /mcp.');
  if (!(meta.code_challenge_methods_supported ?? []).includes('S256')) {
    throw new Error('T3 does not offer PKCE with S256 for /mcp.');
  }

  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const state = b64url(randomBytes(16));

  let server: Server | undefined;
  try {
    let deliver!: (q: URLSearchParams) => void;
    const callback = new Promise<URLSearchParams>((resolve) => (deliver = resolve));
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname !== '/callback') {
        res.writeHead(404).end();
        return;
      }
      res
        .writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
        .end('ArtSCII runner: sign-in received. You can close this tab.');
      deliver(url.searchParams);
    });
    // Loopback only: the code must never be reachable from another machine.
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const redirectUri = `http://127.0.0.1:${port}/callback`;

    const reg = await doFetch(meta.registration_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'ArtSCII runner',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope: MCP_SCOPES,
      }),
    });
    if (!reg.ok) throw new Error(`Client registration answered HTTP ${reg.status}.`);
    const { client_id: clientId } = (await reg.json()) as { client_id: string };

    const authorize = new URL(meta.authorization_endpoint);
    authorize.search = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
      scope: MCP_SCOPES,
      resource: resource.resource,
    }).toString();
    options.showUrl(authorize.toString());

    const timeoutMs = options.timeoutMs ?? SIGNIN_TIMEOUT_MS;
    let timer: NodeJS.Timeout | undefined;
    const params = await Promise.race([
      callback,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`No approval within ${Math.round(timeoutMs / 60000)} minutes.`)),
          timeoutMs,
        );
      }),
    ]).finally(() => clearTimeout(timer));

    if (params.get('error')) {
      throw new Error(
        `The sign-in was refused: ${params.get('error_description') ?? params.get('error')}.`,
      );
    }
    if (params.get('state') !== state)
      throw new Error('The sign-in answer has the wrong state; try again.');
    const iss = params.get('iss');
    if (iss !== null && iss.replace(/\/+$/, '') !== meta.issuer.replace(/\/+$/, '')) {
      throw new Error('The sign-in answer came from another issuer; try again.');
    }
    const code = params.get('code');
    if (!code) throw new Error('The sign-in answer has no code.');

    const tokenRes = await doFetch(meta.token_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
        resource: resource.resource,
      }).toString(),
    });
    if (!tokenRes.ok) throw new Error(`The token endpoint answered HTTP ${tokenRes.status}.`);
    const token = (await tokenRes.json()) as {
      access_token: string;
      expires_in?: number;
      scope?: string;
    };
    if (!token.access_token) throw new Error('The token endpoint returned no access token.');

    const at = now();
    const credential: McpCredential = {
      format: 1,
      resource: resource.resource,
      issuer: meta.issuer,
      clientId,
      accessToken: token.access_token,
      scope: token.scope ?? null,
      obtainedAt: at.toISOString(),
      expiresAt:
        typeof token.expires_in === 'number'
          ? new Date(at.getTime() + token.expires_in * 1000).toISOString()
          : null,
    };
    mkdirSync(path.dirname(options.credentialFile), { recursive: true });
    writeFileSync(options.credentialFile, `${JSON.stringify(credential, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    // On Windows the mode is ignored; the file sits in the user's own LOCALAPPDATA.
    if (process.platform !== 'win32') chmodSync(options.credentialFile, 0o600);
    return credential;
  } finally {
    server?.close();
  }
}
