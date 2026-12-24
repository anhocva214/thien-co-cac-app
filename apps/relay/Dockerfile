# Sync server. Build from the repository root:
#   docker build -f apps/relay/Dockerfile -t ghichu-relay .
#
# No secret goes into the image: pass the variables described in src/env.ts at run time
# (docker run --env-file). Migrations are a separate step, run before the new version:
#   docker run --rm --env-file <file> --network host ghichu-relay node dist/migrate-cli.mjs

# ---- Stage 1: bundle the TypeScript server into plain JavaScript ----
FROM node:26.15.1-trixie-slim AS build
WORKDIR /repo

# Manifests first, so that dependencies are installed again only when they change.
COPY package.json package-lock.json ./
COPY apps/relay/package.json apps/relay/
COPY packages/account-client/package.json packages/account-client/
COPY packages/crypto/package.json packages/crypto/
COPY packages/sync-protocol/package.json packages/sync-protocol/
RUN npm ci --workspace @ghichu/relay --ignore-scripts --no-audit --no-fund

COPY packages/crypto/src packages/crypto/src
COPY packages/sync-protocol/src packages/sync-protocol/src
COPY apps/relay/build.mjs apps/relay/
COPY apps/relay/src apps/relay/src
RUN npm run build --workspace @ghichu/relay

# ---- Stage 2: only Node, the bundle and the migrations ----
FROM node:26.15.1-trixie-slim AS run
WORKDIR /app
# 0.0.0.0 is needed to publish a port. With --network host pass HOST=127.0.0.1 instead, or
# the server is reachable from the internet without HTTPS.
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787

COPY --from=build /repo/apps/relay/dist dist
COPY apps/relay/migrations migrations

USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --start-interval=2s \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/healthz`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

CMD ["node", "dist/main.mjs"]
