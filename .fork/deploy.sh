#!/usr/bin/env bash
# Installs an archive from .fork/build.sh and switches the T3 server to it.
# Usage: .fork/deploy.sh <version> <archive>
# The service launcher trials the new version and rolls back on its own if it doesn't come up.
# The restart ends every agent session, so start this outside the agent (see merge-agent.md).
set -euo pipefail

version=$1 archive=$2
dir=$HOME/.t3/runtime/versions/$version
export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:$PATH"

# `t3 update` skips the download when the version directory carries a matching sentinel.
if [ "$(cat "$dir/.install-complete" 2>/dev/null)" != "$version" ]; then
  rm -rf "$dir"
  mkdir -p "$dir"
  tar -xzf "$archive" -C "$dir" --strip-components=1
  echo "$version" >"$dir/.install-complete"
fi

t3 update "$version" --allow-downgrade --yes </dev/null

ls -1t "$HOME"/t3-builds/*.tar.gz | tail -n +4 | while read -r old; do rm -f "${old%.tar.gz}".*; done
