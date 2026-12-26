import { readFile, stat } from 'node:fs/promises';
import Fastify, { type FastifyInstance } from 'fastify';
import { RENDER_PROBE_PATH } from '@artscii/shared/auth';
import { renderHeaders } from './headers.ts';
import type { HandleResolver, OutputResolver } from './resolver.ts';
import { prepareOutputHtml } from './shim.ts';
import type { RenderSigner } from './signing.ts';

// ADR 0002's text, for an expired and for a wrong signature alike.
export const LINK_INVALID_MESSAGE =
  'This render link has expired. Reload the page to get a new one.';
export const NOT_FOUND_MESSAGE =
  'No output here. Open it again from ArtSCII; if it still fails, the output may have been deleted.';
const ERROR_MESSAGE = 'The output could not be loaded. Reload the page in ArtSCII and try again.';
export const TOO_LARGE_MESSAGE =
  'This output is larger than OUTPUT_MAX_BYTES allows, so the renderer will not load it. Raise the limit ' +
  'in .env and restart the server if the piece is genuine.';

export interface RenderAppOptions {
  signer: RenderSigner;
  resolver: OutputResolver;
  /** Scoring handles (ADR 0008). Without it, a handle URL finds no output. */
  handles?: HandleResolver;
  /** Origins allowed to frame an output (CSP frame-ancestors). */
  appOrigins: readonly string[];
  logger?: boolean;
  /**
   * Files above this size are refused. The shim reads tags with a cost that grows with the square of the
   * file size on crafted input, so the cap keeps one output from stalling the listener.
   */
  maxOutputBytes?: number;
  /** For tests: the clock used to check expiry. */
  now?: () => number;
}

/**
 * The render origin: a second listener that serves untrusted outputs and nothing else. It holds no
 * secrets, sets and reads no cookies, and answers only GET (and the HEAD Fastify adds).
 */
export function buildRenderApp(options: RenderAppOptions): FastifyInstance {
  const { signer, resolver, appOrigins } = options;
  const now = options.now ?? Date.now;
  const headers = renderHeaders(appOrigins);

  const app = Fastify({ logger: options.logger ?? false });

  // onSend runs for every reply, the 403/404/500 pages included, so none of them can be framed by a stranger
  // or render without the sandbox.
  app.addHook('onSend', async (request, reply, payload) => {
    reply.headers(headers);
    reply.removeHeader('set-cookie');
    // The probe is an empty 204 that the app loads cross-site (localhost against 127.0.0.1 in development), so
    // it alone allows a cross-origin read; there is nothing in it to read (ADR 0012).
    if (request.routeOptions.url === RENDER_PROBE_PATH) {
      reply.header('cross-origin-resource-policy', 'cross-origin');
    }
    return payload;
  });

  // The UI's reachability check (ADR 0012): a phone without the LAN CA fails here, where an iframe would fail
  // without a word.
  app.get(RENDER_PROBE_PATH, async (_request, reply) => reply.code(204).send());

  app.get<{
    Params: { id: string };
    Querystring: { seed?: unknown; exp?: unknown; sig?: unknown };
  }>('/o/:id/', async (request, reply) => {
    const { id } = request.params;
    const { seed, exp, sig } = request.query;
    // A `seed` makes the path segment a scoring handle (ADR 0008), signed under its own `v2:` scheme.
    // The signature is checked before the lookup, so an unsigned request cannot probe which ids exist.
    const scoring = seed !== undefined;
    const check = scoring
      ? signer.verifyHandle(seed, id, exp, sig, now())
      : signer.verify(id, exp, sig, now());
    if (!check.ok) {
      return reply.code(403).type('text/plain; charset=utf-8').send(LINK_INVALID_MESSAGE);
    }
    const outputId = scoring ? options.handles?.resolve(seed as string, id) : id;
    const file = outputId === undefined ? null : await resolver.resolve(outputId);
    if (!file) return reply.code(404).type('text/plain; charset=utf-8').send(NOT_FOUND_MESSAGE);
    if (options.maxOutputBytes !== undefined && (await stat(file)).size > options.maxOutputBytes) {
      return reply.code(413).type('text/plain; charset=utf-8').send(TOO_LARGE_MESSAGE);
    }
    const html = await readFile(file, 'utf8');
    return reply.type('text/html; charset=utf-8').send(prepareOutputHtml(html));
  });

  app.setNotFoundHandler((_request, reply) =>
    reply.code(404).type('text/plain; charset=utf-8').send(NOT_FOUND_MESSAGE),
  );

  app.setErrorHandler((error, request, reply) => {
    request.log.error({ err: error }, 'render failed');
    return reply.code(500).type('text/plain; charset=utf-8').send(ERROR_MESSAGE);
  });

  return app;
}
