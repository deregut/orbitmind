# ---- Stage 1: build ----
# Runs natively on the build machine for every target platform: the output is
# plain JS + WASM, so nothing here needs emulating (QEMU arm64 crashed here).
FROM --platform=$BUILDPLATFORM node:20-alpine AS build
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@9.12.0 --activate

# install deps first for layer caching (lockfile is committed; never float)
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.base.json ./
COPY shared/package.json shared/
COPY server/package.json server/
COPY web/package.json web/

RUN pnpm install --frozen-lockfile

COPY shared/ shared/
COPY server/ server/
COPY web/ web/

RUN pnpm --filter @orbitmind/shared build \
 && pnpm --filter @orbitmind/server build \
 && pnpm --filter @orbitmind/web build

# Runtime needs only the external WASM modules: quickjs-emscripten (code_run
# JavaScript) and pyodide (code_run Python).
RUN mkdir -p /out/server && cd /out/server \
 && echo '{"type":"module","private":true}' > package.json \
 && npm install --omit=dev --no-audit --no-fund quickjs-emscripten@0.31.0 pyodide@0.27.2

# ---- Stage 2: production runtime (single container) ----
FROM node:20-alpine AS runtime
ENV NODE_ENV=production \
    WEB_DIST_PATH=/app/web/dist \
    WORKSPACE_ROOT=/workspace
WORKDIR /app

COPY --from=build /out/server/node_modules ./server/node_modules
COPY --from=build /out/server/package.json ./server/package.json
COPY --from=build /app/server/dist ./server/dist
COPY --from=build /app/web/dist ./web/dist

# The workspace volume must be writable by the unprivileged user; a named
# volume inherits this directory's ownership on first mount.
RUN mkdir -p /workspace && chown -R node:node /workspace

# Listens on $PORT (or $SERVER_PORT), default 3000.
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-${SERVER_PORT:-3000}}/api/health" || exit 1

USER node
STOPSIGNAL SIGTERM
CMD ["node", "server/dist/index.js"]
