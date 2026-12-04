# The Home Assistant bridge. Build from the repository root (it bundles the shared workspace package):
#   docker build -f apps/bridge/Dockerfile -t subby-bridge .

FROM node:24-bookworm-slim AS build
WORKDIR /repo
RUN corepack enable
# Every workspace manifest, so the frozen lockfile matches; only the bridge and what it needs are installed.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/
COPY apps/mobile/package.json apps/mobile/
COPY apps/bridge/package.json apps/bridge/
COPY packages/shared/package.json packages/shared/
RUN pnpm install --frozen-lockfile --filter "@subby/bridge..."
COPY packages/shared packages/shared
COPY apps/bridge apps/bridge
RUN pnpm --filter @subby/bridge build

FROM node:24-alpine
ENV NODE_ENV=production DATA_DIR=/data
WORKDIR /app
COPY --from=build /repo/apps/bridge/dist/main.cjs ./
RUN mkdir /data && chown node:node /data
USER node
# The family's keys and data.
VOLUME /data
# Quiet on every start: node:sqlite is experimental, and the mqtt package uses url.parse().
ENTRYPOINT ["node", "--disable-warning=ExperimentalWarning", "--disable-warning=DEP0169", "main.cjs"]
