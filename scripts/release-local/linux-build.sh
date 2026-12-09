#!/bin/bash
# Runs inside the linux.Dockerfile container: unpacks the source tar from stdin, builds and
# smoke-tests the linux-<arch> CLI archive into /out. Same steps as release-slop3.yml's server job.
set -euo pipefail
: "${VERSION:?}" "${ARCH:?}" "${RUST_TARGET:?}"
mkdir -p /work && cd /work
tar -x
# vp can resolve a newer 26.x than engines.node; the CLI executable build requires the exact one.
NODE_VERSION="$(jq -r .engines.node package.json)"
vp env install "$NODE_VERSION" >/dev/null
export VP_NODE_VERSION="$NODE_VERSION" PATH="/root/.local/share/vite-plus/js_runtime/node/$NODE_VERSION/bin:$PATH"
cp .env.example .env
vp install
node scripts/update-release-package-versions.ts "$VERSION"
cargo build --locked --release --manifest-path native/resource-monitor/Cargo.toml --target "$RUST_TARGET"
vp run --filter t3 build
node scripts/apply-web-brand-assets.ts production apps/server/dist/client
node apps/server/scripts/cli.ts build-exe --verbose
mkdir -p "/tmp/resource-monitor/linux-$ARCH"
cp "$CARGO_TARGET_DIR/$RUST_TARGET/release/t3-resource-monitor" "/tmp/resource-monitor/linux-$ARCH/"
node scripts/build-cli-archive.ts --platform linux --arch "$ARCH" --version "$VERSION" \
  --resource-monitor-dir /tmp/resource-monitor --output-dir /out
node scripts/smoke-cli-archive.ts --archive /out/* --expect-version "$VERSION"
