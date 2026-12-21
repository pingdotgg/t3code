#!/bin/bash
# Builds and starts the bench's Linux desktop container with Podman. Run on the Linux host:
#   evals/computer-use/linux/setup.sh <cua-driver version, CUA_DRIVER_VERSION in packages/shared/src/cuaDriverRelease.ts>
# Then point the runner at it: --vm bench@127.0.0.1 --ssh-port 2222. Rerun for a fresh desktop.
set -euo pipefail
version=$1
port=${CUB_SSH_PORT:-2222}
here=$(cd "$(dirname "$0")" && pwd)
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
cp "$here/Containerfile" "$here/session.sh" "$build/"
mkdir "$build/driver"
curl -fsSL "https://github.com/trycua/cua/releases/download/cua-driver-rs-v$version/cua-driver-rs-$version-linux-x86_64-binary.tar.gz" |
  tar -xz -C "$build/driver"
podman build -q -t cub-linux "$build" >/dev/null
podman rm -f cub-linux >/dev/null 2>&1 || true
podman run -d --name cub-linux -p "127.0.0.1:$port:22" --shm-size 1g cub-linux >/dev/null
key=$(cat ~/.ssh/id_ed25519.pub 2>/dev/null || cat ~/.ssh/id_rsa.pub)
podman exec cub-linux sh -c "echo '$key' > /home/bench/.ssh/authorized_keys && chown bench:bench /home/bench/.ssh/authorized_keys && chmod 600 /home/bench/.ssh/authorized_keys"
ssh-keygen -R "[127.0.0.1]:$port" >/dev/null 2>&1 || true
for _ in $(seq 1 60); do
  ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -p "$port" bench@127.0.0.1 test -S /tmp/cub-driver.sock 2>/dev/null && break
  sleep 1
done
ssh -o BatchMode=yes -p "$port" bench@127.0.0.1 '. ~/session.env; /opt/cua-driver/cua-driver --version; /opt/cua-driver/cua-driver call --socket /tmp/cub-driver.sock list_apps "{}" | head -c 400; echo'
