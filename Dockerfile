# syntax=docker/dockerfile:1

# ---- build stage: install deps (incl. native better-sqlite3), build, prune ----
FROM node:22-bookworm-slim AS build
WORKDIR /app

# Toolchain for node-gyp in case better-sqlite3 prebuilds are unavailable.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY . .

ARG VYNMESH_BUILD_COMMIT
RUN echo "$VYNMESH_BUILD_COMMIT" | grep -Eq '^[0-9a-f]{40}$' \
 || { echo "VYNMESH_BUILD_COMMIT build arg must be a 40-char lowercase hex git commit" >&2; exit 1; }

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    VYNMESH_BUILD_COMMIT=${VYNMESH_BUILD_COMMIT}
RUN npm run build \
 && npm prune --omit=dev --no-audit --no-fund \
 && rm -rf .next/cache

# ---- runtime stage ----
FROM node:22-bookworm-slim AS runtime
WORKDIR /app

ARG VYNMESH_BUILD_COMMIT
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3090 \
    VYNMESH_BUILD_COMMIT=${VYNMESH_BUILD_COMMIT}

LABEL org.opencontainers.image.title="vynmesh" \
      org.opencontainers.image.revision="${VYNMESH_BUILD_COMMIT}"

COPY --from=build --chown=node:node /app/package.json /app/package-lock.json /app/next.config.ts ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/public ./public
COPY --from=build --chown=node:node /app/.next ./.next

RUN mkdir -p /app/data && chown -R node:node /app/data

USER node
VOLUME ["/app/data"]
EXPOSE 3090

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3090/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

# Run next directly (not via npm) so SIGTERM reaches the server for graceful shutdown.
CMD ["node", "node_modules/next/dist/bin/next", "start", "-p", "3090"]
