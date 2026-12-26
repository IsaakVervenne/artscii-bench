import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMcpClient, loadMcpCredential, McpError, type McpCredential } from './mcp.ts';
import { signInToMcp } from './mcp-signin.ts';

type Handler = (req: IncomingMessage, body: string, res: ServerResponse) => void;

async function serve(handler: Handler): Promise<{ origin: string; server: Server }> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d: Buffer) => (body += d.toString('utf8')));
    req.on('end', () => handler(req, body, res));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, server };
}

describe('/mcp client', () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  function credential(origin: string): McpCredential {
    return {
      format: 1,
      resource: `${origin}/mcp`,
      issuer: origin,
      clientId: 'client-1',
      accessToken: 'token-abc',
      scope: null,
      obtainedAt: '2026-11-27T10:00:00.000Z',
      expiresAt: null,
    };
  }

  it('initializes a session and calls only the named tool, answering over SSE', async () => {
    const calls: {
      method: string;
      auth: string | undefined;
      session: string | undefined;
      params?: unknown;
    }[] = [];
    let isError = false;
    ({ server } = await serve((req, body, res) => {
      if (req.method === 'DELETE') return void res.writeHead(200).end();
      const msg = JSON.parse(body) as { id?: number; method: string; params?: unknown };
      calls.push({
        method: msg.method,
        auth: req.headers.authorization,
        session: req.headers['mcp-session-id'] as string | undefined,
        params: msg.params,
      });
      if (msg.id === undefined) return void res.writeHead(202).end();
      const result =
        msg.method === 'initialize'
          ? { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 't3' } }
          : { content: [{ type: 'text', text: isError ? 'no such thread' : 'ok' }], isError };
      res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-1' });
      res.end(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`,
      );
    }));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const mcp = createMcpClient({ credential: credential(origin) });

    await mcp.organize('mcp:t1', 'archive');
    expect(calls.map((c) => c.method)).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/call',
    ]);
    expect(calls.every((c) => c.auth === 'Bearer token-abc')).toBe(true);
    expect(calls[2]).toMatchObject({
      session: 'sess-1',
      params: { name: 't3_thread_organize', arguments: { threadId: 'mcp:t1', action: 'archive' } },
    });

    await mcp.interrupt('mcp:t1', 'past its timeout');
    expect(calls.at(-1)!.params).toEqual({
      name: 't3_thread_interrupt',
      arguments: { threadId: 'mcp:t1', reason: 'past its timeout' },
    });

    isError = true;
    await expect(mcp.organize('mcp:t1', 'settle')).rejects.toThrow(/no such thread/);
  });

  it('says to sign in again when /mcp refuses the credential', async () => {
    ({ server } = await serve((_req, _body, res) => {
      res
        .writeHead(401, { 'content-type': 'application/json' })
        .end('{"error":"invalid_mcp_credential"}');
    }));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const err = await createMcpClient({ credential: credential(origin) })
      .organize('mcp:t1', 'archive')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as Error).message).toMatch(/sign-in again/);
  });
});

describe('/mcp sign-in (OAuth with PKCE)', () => {
  let dir: string;
  let server: Server | undefined;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'artscii-mcp-'));
  });
  afterEach(() => {
    server?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('registers, waits for the approval on loopback, checks state and PKCE, and stores the credential', async () => {
    let challenge = '';
    let registeredRedirect = '';
    ({ server } = await serve((req, body, res) => {
      const origin = `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
      const json = (o: object) =>
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(o));
      const url = new URL(req.url!, origin);
      if (url.pathname === '/.well-known/oauth-protected-resource/mcp') {
        return json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
      }
      if (url.pathname === '/.well-known/oauth-authorization-server') {
        return json({
          issuer: origin,
          authorization_endpoint: `${origin}/oauth/mcp/authorize`,
          token_endpoint: `${origin}/oauth/mcp/token`,
          registration_endpoint: `${origin}/oauth/mcp/register`,
          code_challenge_methods_supported: ['S256'],
        });
      }
      if (url.pathname === '/oauth/mcp/register') {
        const reg = JSON.parse(body) as {
          redirect_uris: string[];
          token_endpoint_auth_method: string;
        };
        registeredRedirect = reg.redirect_uris[0]!;
        expect(reg.token_endpoint_auth_method).toBe('none');
        return json({ client_id: 'client-xyz' });
      }
      if (url.pathname === '/oauth/mcp/token') {
        const form = new URLSearchParams(body);
        const ok =
          form.get('code') === 'code-123' &&
          form.get('client_id') === 'client-xyz' &&
          createHash('sha256').update(form.get('code_verifier')!).digest('base64url') === challenge;
        if (!ok) return void res.writeHead(400).end();
        return json({
          access_token: 'access-1',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'orchestration:operate',
        });
      }
      res.writeHead(404).end();
    }));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const file = path.join(dir, 'config', 'mcp-credential.json');

    const credential = await signInToMcp({
      serverOrigin: origin,
      credentialFile: file,
      now: () => new Date('2026-11-27T10:00:00.000Z'),
      // Plays the user approving in the browser: T3 redirects to the loopback callback with the code.
      showUrl: (shown) => {
        const u = new URL(shown);
        challenge = u.searchParams.get('code_challenge')!;
        expect(u.searchParams.get('code_challenge_method')).toBe('S256');
        expect(u.searchParams.get('redirect_uri')).toBe(registeredRedirect);
        expect(registeredRedirect).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
        const back = new URL(registeredRedirect);
        back.search = new URLSearchParams({
          code: 'code-123',
          state: u.searchParams.get('state')!,
          iss: origin,
        }).toString();
        void fetch(back);
      },
    });

    expect(credential).toMatchObject({
      resource: `${origin}/mcp`,
      clientId: 'client-xyz',
      accessToken: 'access-1',
      expiresAt: '2026-11-27T11:00:00.000Z',
    });
    expect(loadMcpCredential(file)).toEqual(credential);
    expect(JSON.parse(readFileSync(file, 'utf8')).accessToken).toBe('access-1');
  });

  it('refuses an answer with the wrong state', async () => {
    ({ server } = await serve((req, _body, res) => {
      const origin = `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
      const json = (o: object) =>
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(o));
      const p = new URL(req.url!, origin).pathname;
      if (p.endsWith('protected-resource/mcp'))
        return json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
      if (p.endsWith('authorization-server')) {
        return json({
          issuer: origin,
          authorization_endpoint: `${origin}/a`,
          token_endpoint: `${origin}/t`,
          registration_endpoint: `${origin}/r`,
          code_challenge_methods_supported: ['S256'],
        });
      }
      if (p === '/r') return json({ client_id: 'c' });
      res.writeHead(404).end();
    }));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    await expect(
      signInToMcp({
        serverOrigin: origin,
        credentialFile: path.join(dir, 'c.json'),
        showUrl: (shown) => {
          const redirect = new URL(new URL(shown).searchParams.get('redirect_uri')!);
          redirect.search = 'code=x&state=forged';
          void fetch(redirect);
        },
      }),
    ).rejects.toThrow(/wrong state/);
  });
});
