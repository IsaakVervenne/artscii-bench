import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { HEALTH_PATH, HEALTHY, type Health } from '@artscii/shared/health';
import { LOCAL_AUTH, registerAuthGuard, type AuthService } from './auth/guard.ts';
import { registerStateChangeGuard } from './security/state-change.ts';

export interface AppOptions {
  logger?: FastifyServerOptions['logger'];
  /** Sign-in and tokens (ADR 0012). Tests that pass nothing get a loopback app without sign-in. */
  auth?: AuthService;
}

export interface RegisteredRoute {
  method: string;
  url: string;
  auth: string;
}

const registered = new WeakMap<FastifyInstance, RegisteredRoute[]>();

/** Every route registered on an app from `buildApp`, with its auth scope; the route-auth test walks them all. */
export function registeredRoutes(app: FastifyInstance): readonly RegisteredRoute[] {
  return registered.get(app) ?? [];
}

export function buildApp(options: AppOptions = {}): FastifyInstance {
  const app = Fastify({ logger: options.logger ?? false });
  const routes: RegisteredRoute[] = [];
  registered.set(app, routes);
  app.addHook('onRoute', (route) => {
    const auth = route.config?.auth ?? 'ui';
    for (const method of [route.method].flat()) routes.push({ method, url: route.url, auth });
  });
  // Before any route: no route may change state on a GET, and other methods need the custom header.
  registerStateChangeGuard(app);
  // Then who is asking: every route not marked public needs a session or a token while sign-in is on.
  registerAuthGuard(app, options.auth ?? LOCAL_AUTH);
  app.get(HEALTH_PATH, { config: { auth: 'public' } }, async (): Promise<Health> => HEALTHY);
  return app;
}
