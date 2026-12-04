# The Home Assistant bridge, for Docker and as a Home Assistant app. Build from the repository root (it bundles the shared workspace package):
#   docker build -f apps/bridge/Dockerfile -t subby-bridge .

# The bundle is plain JavaScript: built once, on the machine's own platform.
FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS build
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

# Home Assistant's names for the platforms (its Supervisor reads the labels).
FROM node:24-alpine AS base-amd64
LABEL io.hass.arch=amd64
FROM node:24-alpine AS base-arm64
LABEL io.hass.arch=aarch64

FROM base-${TARGETARCH}
ARG VERSION=dev
LABEL io.hass.type=app io.hass.version=$VERSION
ENV NODE_ENV=production DATA_DIR=/data
WORKDIR /app
COPY --from=build /repo/apps/bridge/dist/main.cjs ./
# Starts as root and goes on as `node` (dropRoot in src/config.ts).
# The family's keys and data.
VOLUME /data
# Quiet on every start: node:sqlite is experimental, and the mqtt package uses url.parse().
ENTRYPOINT ["node", "--disable-warning=ExperimentalWarning", "--disable-warning=DEP0169", "main.cjs"]
