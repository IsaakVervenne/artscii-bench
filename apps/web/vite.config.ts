import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import { inBaseLayer, isBaseStylesheet } from './src/themes/layers.ts';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const webRoot = fileURLToPath(new URL('./', import.meta.url));

/** Puts the app's non-theme stylesheets in `@layer base`, under the unlayered themes (src/themes/layers.ts). */
function baseLayer(): Plugin {
  return {
    name: 'artscii-base-layer',
    // Before Vite's own CSS plugin, which turns the stylesheet into a module.
    enforce: 'pre',
    transform(code, id) {
      return isBaseStylesheet(id) ? { code: inBaseLayer(code), map: null } : null;
    },
  };
}

export default defineConfig(({ mode }) => {
  // Same .env as the server, so a changed PORT moves the proxy target too.
  const env = loadEnv(mode, repoRoot, '');
  const serverPort = env.PORT || '8787';
  // UI_PORT lets several dev servers share a host.
  const uiPort = Number(env.UI_PORT) || 5173;
  // Vite answers only localhost and IP addresses by default. A browser that opens the dev UI by its tailnet
  // name (tailscale serve in front of this port, ADR 0012) needs that name allowed; APP_ORIGINS already lists it.
  // Only plain names: Vite reads a leading dot as "every subdomain", and the server refuses such origins anyway.
  const allowedHosts = (env.APP_ORIGINS ?? '')
    .split(/[\s,]+/)
    .filter(Boolean)
    .flatMap((origin) => {
      try {
        const name = new URL(origin).hostname;
        return /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i.test(name) ? [name] : [];
      } catch {
        return [];
      }
    });
  return {
    plugins: [baseLayer(), react()],
    server: {
      port: uiPort,
      strictPort: true,
      // Vite's default lets a page on any other localhost port read the API through the proxy, and send the header the
      // state-change guard asks for. The UI is same-origin, so it needs no CORS at all.
      cors: false,
      ...(allowedHosts.length > 0 ? { allowedHosts } : {}),
      // The dev server has no sign-in, and by default /@fs/ serves any file of the workspace, DATA_DIR's ./data
      // (database, outputs, render URL key) included. Behind a tailnet name that would bypass sign-in, so it
      // serves only the UI, the shared package and the installed packages (src/dev-server.test.ts).
      fs: {
        allow: [
          webRoot,
          path.join(repoRoot, 'packages/shared'),
          path.join(repoRoot, 'node_modules'),
        ],
      },
      proxy: { '/api': `http://127.0.0.1:${serverPort}` },
    },
  };
});
