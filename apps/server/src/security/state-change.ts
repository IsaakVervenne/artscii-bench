import type { FastifyInstance } from 'fastify';
import { STATE_CHANGE_HEADER, STATE_CHANGE_HEADER_VALUE } from '@artscii/shared/security';

// GET, HEAD and OPTIONS never change state in this app. Every other method needs the
// custom header, which an output page on the same site cannot send: a form cannot set headers, and a script
// would need a CORS preflight that the app never answers.
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export const MISSING_HEADER_MESSAGE =
  `This request changes data but lacks the ${STATE_CHANGE_HEADER} header. ` +
  'Send it from the ArtSCII UI, or add the header to your API call.';

export function registerStateChangeGuard(app: FastifyInstance): void {
  app.addHook('onRequest', async (request, reply) => {
    if (SAFE_METHODS.has(request.method)) return;
    if (request.headers[STATE_CHANGE_HEADER] === STATE_CHANGE_HEADER_VALUE) return;
    await reply.code(403).type('text/plain; charset=utf-8').send(MISSING_HEADER_MESSAGE);
  });
}
