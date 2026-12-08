# syntax=docker/dockerfile:1.7

FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS builder

WORKDIR /workspace

ENV CI=true
ENV NODE_OPTIONS=--max-old-space-size=4096
ENV VITE_HOSTED_APP_CHANNEL=latest
ENV T3CODE_WEB_SOURCEMAP=false

# Install pnpm and Vite+ CLI matching package.json / pnpm-workspace.yaml
RUN npm install -g pnpm@12.26.0 vite-plus@1.9.0

# Copy root manifests, patches, license configs, and workspace packages needed for @t3tools/web
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs tsconfig.base.json tsconfig.effect.json vite.config.ts third-party-licenses.config.json ./
COPY patches ./patches
COPY third-party-licenses ./third-party-licenses
COPY packages ./packages
COPY scripts ./scripts
COPY infra/task-cache ./infra/task-cache
COPY assets ./assets
COPY apps/web ./apps/web
COPY apps/server/package.json ./apps/server/package.json
COPY apps/server/src/device/deviceToolVersions.json ./apps/server/src/device/deviceToolVersions.json
COPY apps/desktop/package.json ./apps/desktop/package.json
COPY native/libghostty-vt/LICENSE ./native/libghostty-vt/LICENSE

RUN vp install --ignore-scripts --filter '@t3tools/scripts...' --filter '@t3tools/web...'

RUN vp run --filter @t3tools/web build \
  && node scripts/apply-web-brand-assets.ts --channel "${VITE_HOSTED_APP_CHANNEL}"

FROM caddy:2-alpine AS runtime

ENV PORT=80
ENV RIPARIAN_AUTH_MODE=clerk
ENV RIPARIAN_AUTH_BASE_URL=
ENV RIPARIAN_RELAY_URL=

COPY --from=builder /workspace/apps/web/dist /srv/www
COPY docker/t3code-web-entrypoint.sh /usr/local/bin/t3code-web-entrypoint.sh
RUN chmod +x /usr/local/bin/t3code-web-entrypoint.sh

RUN cat <<'EOF' > /etc/caddy/Caddyfile
:{$PORT:80} {
	root * /srv/www
	encode zstd gzip

	@configJs path /config.js
	header @configJs Cache-Control "no-store, max-age=0"

	@immutableAssets path /assets/*
	header @immutableAssets Cache-Control "public, max-age=31536000, immutable"

	try_files {path} /index.html
	file_server
}
EOF

EXPOSE 80

ENTRYPOINT ["/usr/local/bin/t3code-web-entrypoint.sh"]
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
