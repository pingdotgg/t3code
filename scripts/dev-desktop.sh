#!/bin/sh
set -eu

SCRIPT_DIR="$(CDPATH='' cd -P -- "$(dirname -- "$0")" && pwd)"

find_go() {
  if command -v go >/dev/null 2>&1; then
    command -v go
    return 0
  fi

  for candidate in \
    "/usr/local/go/bin/go" \
    "/opt/homebrew/bin/go" \
    "${HOME:-}/go/bin/go" \
    "${HOME:-}/.local/go/bin/go"
  do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done

  return 1
}

GO_BIN="$(find_go || true)"
if [ -z "$GO_BIN" ]; then
  printf 'dev-desktop: Go toolchain is required but was not found on PATH.\n' >&2
  printf 'Install Go 1.22+:\n' >&2
  printf '  macOS (Homebrew): brew install go\n' >&2
  printf '  Other platforms:  https://go.dev/dl/\n' >&2
  exit 1
fi

exec "$GO_BIN" run -C "$SCRIPT_DIR/dev-desktop" . "$@"
