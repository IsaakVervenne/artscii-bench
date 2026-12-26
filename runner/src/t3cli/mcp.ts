// The runner's only use of T3's `/mcp` endpoint (ADR 0001): `t3_thread_interrupt`, and `t3_thread_organize`
// with `archive`, `unarchive` and `settle`. The CLI has no archive or stop command. `/mcp` refuses
// `t3 auth session issue` tokens and takes only a credential from the one-time OAuth sign-in
// (mcp-signin.ts), which stays in the runner's config folder on this host.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export const MCP_CREDENTIAL_FILE = 'mcp-credential.json';
export const MCP_PROTOCOL_VERSION = '2025-06-18';
export const ORGANIZE_ACTIONS = ['archive', 'unarchive', 'settle'] as const;
export type OrganizeAction = (typeof ORGANIZE_ACTIONS)[number];

export const mcpCredentialSchema = z.object({
  format: z.literal(1),
  /** The `/mcp` URL the token was issued for (the protected resource). */
  resource: z.string().url(),
  issuer: z.string().url(),
  clientId: z.string().min(1),
  accessToken: z.string().min(1),
  scope: z.string().nullable(),
  obtainedAt: z.string(),
  expiresAt: z.string().nullable(),
});
export type McpCredential = z.infer<typeof mcpCredentialSchema>;

export interface T3Mcp {
  interrupt(threadId: string, reason: string): Promise<void>;
  organize(threadId: string, action: OrganizeAction): Promise<void>;
}

export class McpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpError';
  }
}

/** The local T3 server's origin, from `<T3 home>/userdata/server-runtime.json`. */
export function readServerOrigin(t3Home: string): string | null {
  try {
    const runtime = JSON.parse(
      readFileSync(path.join(t3Home, 'userdata', 'server-runtime.json'), 'utf8'),
    ) as { origin?: unknown };
    return typeof runtime.origin === 'string' ? runtime.origin : null;
  } catch {
    return null;
  }
}

export function loadMcpCredential(file: string): McpCredential | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  const parsed = mcpCredentialSchema.safeParse(JSON.parse(text));
  if (!parsed.success) {
    throw new McpError(
      `${file} is not a credential this runner wrote. Run the /mcp sign-in again.`,
    );
  }
  return parsed.data;
}

type Fetch = typeof fetch;

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id?: number | string;
  result?: unknown;
  error?: { code: number; message: string };
}

/** A Streamable HTTP response is either one JSON body or an event stream whose `data:` lines carry messages. */
async function readResponse(res: Response, id: number): Promise<JsonRpcResponse | null> {
  const type = res.headers.get('content-type') ?? '';
  const text = await res.text();
  if (!text.trim()) return null;
  const messages: unknown[] = type.includes('text/event-stream')
    ? text
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => JSON.parse(l.slice(5).trim()) as unknown)
    : [JSON.parse(text) as unknown];
  for (const m of messages.flat()) {
    if (m && typeof m === 'object' && (m as JsonRpcResponse).id === id) return m as JsonRpcResponse;
  }
  return null;
}

export function createMcpClient(options: {
  credential: McpCredential;
  fetch?: Fetch;
  clientVersion?: string;
}): T3Mcp {
  const { credential } = options;
  const doFetch = options.fetch ?? fetch;
  let nextId = 1;

  async function post(
    body: object,
    session: string | null,
  ): Promise<{ res: Response; id: number | null }> {
    const id = 'id' in body ? (body as { id: number }).id : null;
    const headers: Record<string, string> = {
      authorization: `Bearer ${credential.accessToken}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': MCP_PROTOCOL_VERSION,
    };
    if (session) headers['mcp-session-id'] = session;
    const res = await doFetch(credential.resource, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', ...body }),
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 401 || res.status === 403) {
      throw new McpError(
        `/mcp refused the runner's credential (HTTP ${res.status}). Run the /mcp sign-in again ` +
          '(npm run mcp-signin -w @artscii/runner).',
      );
    }
    if (!res.ok && res.status !== 202) {
      throw new McpError(`/mcp answered HTTP ${res.status}.`);
    }
    return { res, id };
  }

  async function callTool(name: string, args: Record<string, unknown>): Promise<void> {
    const initId = nextId++;
    const init = await post(
      {
        id: initId,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'artscii-runner', version: options.clientVersion ?? '0.0.0' },
        },
      },
      null,
    );
    const session = init.res.headers.get('mcp-session-id');
    const initReply = await readResponse(init.res, initId);
    if (!initReply || initReply.error) {
      throw new McpError(`/mcp initialize failed: ${initReply?.error?.message ?? 'no answer'}.`);
    }
    const notified = await post({ method: 'notifications/initialized' }, session);
    await notified.res.text();

    const callId = nextId++;
    const call = await post(
      { id: callId, method: 'tools/call', params: { name, arguments: args } },
      session,
    );
    const reply = await readResponse(call.res, callId);
    if (session) {
      // Ends the session; T3 drops idle ones anyway, so a failure here changes nothing.
      await doFetch(credential.resource, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${credential.accessToken}`, 'mcp-session-id': session },
      }).catch(() => undefined);
    }
    if (!reply) throw new McpError(`/mcp gave no answer to ${name}.`);
    if (reply.error) throw new McpError(`${name} failed: ${reply.error.message}`);
    const result = reply.result as {
      isError?: boolean;
      content?: { type: string; text?: string }[];
    };
    if (result?.isError) {
      const text = (result.content ?? [])
        .map((c) => c.text ?? '')
        .join(' ')
        .trim();
      throw new McpError(`${name} failed: ${text || 'the tool reported an error'}`);
    }
  }

  return {
    interrupt: (threadId, reason) =>
      callTool('t3_thread_interrupt', { threadId, reason: reason.slice(0, 2000) }),
    organize: (threadId, action) => callTool('t3_thread_organize', { threadId, action }),
  };
}
