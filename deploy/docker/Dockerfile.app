# syntax=docker/dockerfile:1
# The ArtSCII app: API server, render listener and the built UI in one Node process (ADR 0020).
#
#   docker build -f deploy/docker/Dockerfile.app -t artscii-app .
#
# Node 24 runs the server's TypeScript directly (no server build step, AGENTS.md); only the UI is built, by Vite.
# Runtime needs, for the compose file:
#   - DATA_DIR (/data) on a volume: database, outputs, captures, exports, render URL key. It must be writable by
#     uid 1000 (the image's `node` user).
#   - read_only: true with a tmpfs on /tmp (the server writes nothing outside DATA_DIR; the tmpfs is a safety net).
#   - HOST=0.0.0.0 turns sign-in on (ADR 0012): APP_ORIGINS and RENDER_ORIGIN are then required, https unless
#     loopback. Tokens come from `docker exec <container> node apps/server/src/auth/cli.ts create ...`.

# node:24.23.0-bookworm-slim, multi-arch index digest. Bump tag and digest together.
ARG NODE_IMAGE=node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

# --- every workspace's manifest, so `npm ci` sees the whole lockfile -------------------------------------------
FROM ${NODE_IMAGE} AS manifests
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
COPY apps/web/package.json apps/web/
COPY apps/server/package.json apps/server/
COPY packages/shared/package.json packages/shared/
COPY runner/package.json runner/
COPY workers/capture/package.json workers/capture/

# --- the UI build: all dependencies, then Vite -------------------------------------------------------------------
FROM manifests AS ui
# .npmrc keeps ignore-scripts=true: better-sqlite3 ships its binaries, nothing else needs an install script.
RUN npm ci --no-audit --no-fund
COPY tsconfig.base.json tsconfig.json ./
COPY packages/shared packages/shared
# The UI's browser tests import the capture harness, and `tsc -p .` in the build checks them too.
COPY workers/capture workers/capture
COPY apps/web apps/web
RUN npm run build -w @artscii/web

# --- runtime dependencies of the server only (and the runner and shared code it imports) ------------------------
FROM manifests AS server-deps
# npm still installs the capture worker's packages: @artscii/capture is a devDependency of the server, and npm
# follows the workspace link anyway. The server never imports them at runtime (only its browser tests do), so
# Chromium's driver and the ffmpeg binary are removed from the app image.
RUN npm ci --omit=dev --workspace @artscii/server --no-audit --no-fund \
 && rm -rf node_modules/playwright-core node_modules/@ffmpeg-installer node_modules/@artscii/capture \
 && npm cache clean --force

# --- runtime ------------------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE}
ENV NODE_ENV=production \
    DATA_DIR=/data \
    HOST=0.0.0.0 \
    PORT=8787 \
    RENDER_PORT=8788 \
    ARTSCII_UI_DIR=/app/apps/web/dist
WORKDIR /app
COPY --from=server-deps /app/node_modules node_modules
COPY package.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/shared/src packages/shared/src
COPY runner/package.json runner/
COPY runner/src runner/src
COPY apps/server/package.json apps/server/
COPY apps/server/src apps/server/src
COPY apps/server/migrations apps/server/migrations
# The server imports prompt and rubric versions from these folders on every start.
COPY prompts prompts
COPY rubrics rubrics
COPY --from=ui /app/apps/web/dist apps/web/dist
# Fails the build if better-sqlite3's shipped binary does not load here (ignore-scripts skipped any rebuild).
RUN node -e "new (require('better-sqlite3'))(':memory:').prepare('select 1').get()" \
 && mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8787 8788
HEALTHCHECK --interval=30s --timeout=10s --start-period=20s --retries=3 \
  CMD ["node", "apps/server/src/healthcheck.ts"]
CMD ["node", "apps/server/src/index.ts"]
