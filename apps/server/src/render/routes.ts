import type { FastifyInstance } from 'fastify';
import { isOutputId, type RenderUrl } from '@artscii/shared/render';
import type { OutputResolver } from './resolver.ts';
import type { RenderSigner } from './signing.ts';

export interface RenderUrlRouteOptions {
  signer: RenderSigner;
  resolver: OutputResolver;
  /** Public base of the render listener, e.g. http://127.0.0.1:8788. */
  renderOrigin: string;
}

/** The API side: mints a signed render URL for the UI. Read-only, so a GET is allowed. */
export function registerRenderUrlRoute(app: FastifyInstance, options: RenderUrlRouteOptions): void {
  const { signer, resolver, renderOrigin } = options;

  app.get<{ Params: { outputId: string } }>(
    '/api/render-url/:outputId',
    async (request, reply): Promise<RenderUrl | string> => {
      const { outputId } = request.params;
      if (!isOutputId(outputId) || !(await resolver.resolve(outputId))) {
        return reply
          .code(404)
          .type('text/plain; charset=utf-8')
          .send('No output with this id. Open it again from the run list.');
      }
      const { path, exp } = signer.sign(outputId);
      reply.header('cache-control', 'no-store');
      return { url: `${renderOrigin}${path}`, expiresAt: new Date(exp * 1000).toISOString() };
    },
  );
}
