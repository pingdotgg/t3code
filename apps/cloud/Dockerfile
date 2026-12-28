# syntax=docker/dockerfile:1
# Build from the repository root: docker build -f apps/cloud/Dockerfile .
FROM node:26.15.1-alpine AS dependencies
COPY --from=ghcr.io/pnpm/pnpm:12.26.0-alpine /opt/pnpm /opt/pnpm
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs ./
COPY patches patches
COPY apps/cloud/package.json apps/cloud/
COPY packages/contracts/package.json packages/contracts/
COPY packages/shared/package.json packages/shared/
# Most patches belong to packages this image leaves out, which pnpm otherwise treats as an error.
RUN --mount=type=cache,id=pnpm,target=/var/cache/pnpm \
    --mount=type=cache,id=pnpm-metadata,target=/root/.cache/pnpm \
    /opt/pnpm/pnpm install --store-dir /var/cache/pnpm --package-import-method copy \
    --prod --no-optional --frozen-lockfile --ignore-scripts --config.allowUnusedPatches=true \
    --filter @cabricode/cloud...

FROM node:26.15.1-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=dependencies /app .
# Node runs the TypeScript sources as they are; there is nothing to build.
COPY packages/contracts packages/contracts
COPY packages/shared packages/shared
COPY apps/cloud apps/cloud
WORKDIR /app/apps/cloud
USER node
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=5s --start-period=20s --start-interval=1s \
    CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT ?? 8080}/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["node", "src/main.ts"]
# Migrations never run by themselves: start the image once with `migrate` before each new version.
CMD ["serve"]
