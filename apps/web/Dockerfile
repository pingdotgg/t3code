# syntax=docker/dockerfile:1
# Build from the repository root: docker build -f apps/web/Dockerfile .
FROM node:26.15.1-alpine AS build
COPY --from=ghcr.io/pnpm/pnpm:12.26.0-alpine /opt/pnpm /opt/pnpm
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs ./
COPY patches patches
COPY apps/web/package.json apps/web/
COPY apps/web/deps apps/web/deps
COPY packages packages
# Most patches belong to packages this image leaves out, which pnpm otherwise treats as an error.
# Optional dependencies stay: the bundler's native binding is one.
RUN --mount=type=cache,id=pnpm,target=/var/cache/pnpm \
    --mount=type=cache,id=pnpm-metadata,target=/root/.cache/pnpm \
    /opt/pnpm/pnpm install --store-dir /var/cache/pnpm --package-import-method copy \
    --frozen-lockfile --ignore-scripts --config.allowUnusedPatches=true --filter @t3tools/web...
COPY . .
WORKDIR /app/apps/web
# The bundle takes the cloud's address from the page it runs on, so one image serves any hostname.
ENV VITE_T3CODE_RELAY_URL=same-origin T3CODE_WEB_SOURCEMAP=0
RUN ["node_modules/.bin/vp", "build"]

FROM nginxinc/nginx-unprivileged:stable-alpine
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=5s --start-period=5s --start-interval=1s \
    CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8080/"]
