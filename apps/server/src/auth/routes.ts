import type { FastifyInstance, FastifyReply } from 'fastify';
import type { z } from 'zod';
import {
  AUTH_HOSTS_PATH,
  AUTH_SESSION_PATH,
  AUTH_SIGN_IN_PATH,
  AUTH_SIGN_OUT_PATH,
  AUTH_TOKENS_PATH,
  HOST_ID_PATTERN,
  createTokenRequestSchema,
  signInRequestSchema,
  type AuthSession,
  type RevokeResult,
  type TokenCreated,
  type TokenView,
} from '@artscii/shared/auth';
import { clearedSessionCookie, readCookie, sessionCookie } from './cookies.ts';
import { authOf, type AuthService } from './guard.ts';
import { SESSION_TTL_MS } from './store.ts';

export interface AuthRoutesOptions {
  auth: AuthService;
  /** Handed to the signed-in UI for its render-origin probe. */
  renderOrigin: string;
  now?: () => Date;
}

export const BAD_TOKEN =
  'That token is not a valid UI token. Paste the whole artscii_… value; make a new one with ' +
  'npm run auth -- create ui if it was revoked.';
export const NO_SIGN_IN_NEEDED =
  'This server listens on loopback and needs no sign-in. Set ARTSCII_AUTH=on to try the sign-in locally.';
const NO_STORE =
  'The server has no token store in this setup, so tokens cannot be made or revoked here.';

function parse<T>(schema: z.ZodType<T>, body: unknown, reply: FastifyReply): T | undefined {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  void reply.code(400).send({
    error: `Bad request: ${issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : 'invalid body'}.`,
  });
  return undefined;
}

/** Sign-in, sign-out and the token list. Every answer is `no-store`: none of it belongs in a cache. */
export function authRoutes(app: FastifyInstance, options: AuthRoutesOptions): void {
  const { auth, renderOrigin } = options;
  const { config, store } = auth;
  const now = options.now ?? (() => new Date());

  app.addHook('onSend', async (request, reply, payload) => {
    if (request.url.startsWith('/api/auth/')) reply.header('cache-control', 'no-store');
    return payload;
  });

  app.get(AUTH_SESSION_PATH, { config: { auth: 'public' } }, async (req): Promise<AuthSession> => {
    const signedIn = authOf(req).kind === 'session';
    const open = !config.enabled || signedIn;
    return { required: config.enabled, signedIn, renderOrigin: open ? renderOrigin : null };
  });

  app.post(AUTH_SIGN_IN_PATH, { config: { auth: 'public' } }, async (req, reply) => {
    if (!config.enabled) return reply.code(409).send({ error: NO_SIGN_IN_NEEDED });
    const body = parse(signInRequestSchema, req.body, reply);
    if (!body) return;
    const identity = store?.verifyToken(body.token, 'ui') ?? null;
    if (!identity || !store) return reply.code(401).send({ error: BAD_TOKEN });
    const session = store.createSession(identity.tokenId);
    // Rounded up: the store's clock read came a few ms earlier, and a floor would make a 30-day cookie a second
    // short. The server checks the session's expiry itself, so a cookie that outlives it by <1 s opens nothing.
    const maxAge = Math.ceil(Math.min(SESSION_TTL_MS, +session.expiresAt - +now()) / 1000);
    reply.header('set-cookie', sessionCookie(config, session.cookieValue, maxAge));
    const view: AuthSession = { required: true, signedIn: true, renderOrigin };
    return view;
  });

  // Public, so an expired session can still clear its cookie; it ends only the session whose secret it holds.
  app.post(AUTH_SIGN_OUT_PATH, { config: { auth: 'public' } }, async (req, reply) => {
    const value = readCookie(req.headers.cookie, config.cookieName);
    if (value && store) store.deleteSession(value);
    reply.header('set-cookie', clearedSessionCookie(config));
    const view: AuthSession = { required: config.enabled, signedIn: false, renderOrigin: null };
    return view;
  });

  app.get(AUTH_TOKENS_PATH, async (_req, reply): Promise<TokenView[] | void> => {
    if (!store) return reply.code(503).send({ error: NO_STORE });
    return store.listTokens();
  });

  app.post(AUTH_TOKENS_PATH, async (req, reply): Promise<TokenCreated | void> => {
    if (!store) return reply.code(503).send({ error: NO_STORE });
    const body = parse(createTokenRequestSchema, req.body, reply);
    if (!body) return;
    const result = store.createToken(body);
    if (!result.ok) return reply.code(409).send({ error: result.error });
    req.log.info(
      { tokenId: result.token.id, kind: result.token.kind, hostId: result.token.hostId },
      'token created',
    );
    return reply.code(201).send({ token: result.token, secret: result.secret });
  });

  app.post<{ Params: { tokenId: string } }>(
    `${AUTH_TOKENS_PATH}/:tokenId/revoke`,
    async (req, reply): Promise<RevokeResult | void> => {
      if (!store) return reply.code(503).send({ error: NO_STORE });
      if (!store.revokeToken(req.params.tokenId)) {
        return reply.code(404).send({
          error: 'No live token with this id. Reload the list; it may be revoked already.',
        });
      }
      req.log.info({ tokenId: req.params.tokenId }, 'token revoked');
      return { revoked: 1 };
    },
  );

  app.post<{ Params: { hostId: string } }>(
    `${AUTH_HOSTS_PATH}/:hostId/revoke`,
    async (req, reply): Promise<RevokeResult | void> => {
      if (!store) return reply.code(503).send({ error: NO_STORE });
      const { hostId } = req.params;
      if (!HOST_ID_PATTERN.test(hostId)) {
        return reply
          .code(400)
          .send({ error: 'A host id is lowercase letters, digits and dashes.' });
      }
      const revoked = store.revokeHost(hostId);
      req.log.info({ hostId, revoked }, 'runner tokens of a host revoked');
      return { revoked };
    },
  );
}
