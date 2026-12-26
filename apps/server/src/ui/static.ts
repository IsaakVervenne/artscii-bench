// The built UI on the app port (ADR 0020). In development Vite serves the UI on its own port and proxies
// /api here; in the app image there is no Vite, so the server serves `apps/web/dist` itself when ARTSCII_UI_DIR
// points at it. ADR 0005 already lists the app port as a frame ancestor for this.
//
// The files are read once at start and only those files are served: no path from a request ever reaches the file
// system, so there is nothing to traverse. They are public (ADR 0020): the bundle holds no data, and the sign-in
// form is part of it. Every API call it makes still goes through the guard.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { REPO_ROOT } from '../config.ts';

type Env = Record<string, string | undefined>;

/** What a Vite build of apps/web emits; anything else in the folder is not served. */
const TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

interface UiFile {
  body: Buffer;
  type: string;
}

export interface UiBundle {
  index: Buffer;
  /** Files under `assets/`, keyed by their path below it with forward slashes. */
  assets: ReadonlyMap<string, UiFile>;
}

/** ARTSCII_UI_DIR, resolved against the repository root like DATA_DIR; null when unset (development). */
export function resolveUiDir(env: Env = process.env): string | null {
  const raw = env.ARTSCII_UI_DIR?.trim();
  return raw ? path.resolve(REPO_ROOT, raw) : null;
}

function walk(dir: string, prefix: string, out: Map<string, UiFile>): void {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    if (statSync(full).isDirectory()) {
      walk(full, rel, out);
      continue;
    }
    const type = TYPES[path.extname(name).toLowerCase()];
    if (type) out.set(rel, { body: readFileSync(full), type });
  }
}

/** Reads the build once. Refuses to start without its index.html, which a missing `npm run build` would cause. */
export function loadUiBundle(dir: string): UiBundle {
  let index: Buffer;
  try {
    index = readFileSync(path.join(dir, 'index.html'));
  } catch {
    throw new Error(
      `ARTSCII_UI_DIR is "${dir}", which has no index.html. Build the UI with npm run build -w @artscii/web, ` +
        'or remove ARTSCII_UI_DIR to serve the UI from the Vite dev server instead.',
    );
  }
  const assets = new Map<string, UiFile>();
  const assetDir = path.join(dir, 'assets');
  try {
    if (statSync(assetDir).isDirectory()) walk(assetDir, '', assets);
  } catch {
    // A build without assets is odd but serves its index.html.
  }
  return { index, assets };
}

/**
 * `GET /` and `GET /assets/*`. The UI routes by hash (src/routes.ts), so `/` is its only page. Asset names carry a
 * content hash, so they are cached for good; the page itself is revalidated, so a new image shows a new UI.
 */
export function uiRoutes(app: FastifyInstance, bundle: UiBundle): void {
  app.get('/', { config: { auth: 'public' } }, async (_request, reply) =>
    reply
      .header('content-type', 'text/html; charset=utf-8')
      .header('cache-control', 'no-cache')
      .header('x-content-type-options', 'nosniff')
      // Nothing frames the app; an output page that tried would only show it to trick a click.
      .header('x-frame-options', 'DENY')
      .header('content-security-policy', "frame-ancestors 'none'")
      .send(bundle.index),
  );
  app.get<{ Params: { '*': string } }>(
    '/assets/*',
    { config: { auth: 'public' } },
    async (request, reply) => {
      const file = bundle.assets.get(request.params['*']);
      if (!file) {
        return reply
          .code(404)
          .header('cache-control', 'no-store')
          .send({ error: 'No such file in the UI build. Reload the page to get the current UI.' });
      }
      return reply
        .header('content-type', file.type)
        .header('cache-control', 'public, max-age=31536000, immutable')
        .header('x-content-type-options', 'nosniff')
        .send(file.body);
    },
  );
}
