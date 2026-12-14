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

# Build first and exec the binary: `exec go run` leaves the launcher as a child
# of the Go tool, so signalling the recorded PID would not reach it.
CACHE_DIR="$SCRIPT_DIR/../.zero/caches"
LAUNCHER_BIN="$CACHE_DIR/dev-desktop"
TMP_BIN="$CACHE_DIR/dev-desktop.$$.tmp"
mkdir -p "$CACHE_DIR"
trap 'rm -f "$TMP_BIN"' EXIT INT TERM
"$GO_BIN" build -C "$SCRIPT_DIR/dev-desktop" -o "$TMP_BIN" .
mv -f "$TMP_BIN" "$LAUNCHER_BIN"
trap - EXIT INT TERM
exec "$LAUNCHER_BIN" "$@"
