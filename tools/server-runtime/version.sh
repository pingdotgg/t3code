#!/usr/bin/env bash
# Prints the fork version of HEAD: <upstream release merged in>-gils.<commits on HEAD>, for example
# 0.1.13-gils.5672. The count grows with every merge to main, so a newer main is a newer version,
# and it maps back to exactly one commit of main. Needs the full history (no shallow clone).
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
if [ "$(git rev-parse --is-shallow-repository)" = true ]; then
  echo "version.sh needs the full history; run git fetch --unshallow or pass --version" >&2
  exit 65
fi
printf '%s-gils.%s\n' "$(tr -d '[:space:]' <tools/server-runtime/UPSTREAM_VERSION)" "$(git rev-list --count HEAD)"
