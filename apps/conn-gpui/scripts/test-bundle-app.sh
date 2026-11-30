#!/usr/bin/env bash
# Checks that bundle-app.sh builds `conn-browser-panel` for the chosen profile and fails when the
# binary is still missing. Runs bundle-app.sh in a scratch tree with stub `cargo`, `codesign` and
# `security`, so it needs no Rust build and no signing identity (runs on Linux CI too).
set -euo pipefail
SCRIPTS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

FAILURES=0
fail() {
  echo "FAIL: $*" >&2
  FAILURES=$((FAILURES + 1))
}

# Scratch layout: <repo>/apps/conn-gpui/scripts/bundle-app.sh plus stubs on PATH.
setup() {
  local repo="$WORK/$1"
  mkdir -p "$repo/apps/conn-gpui/scripts" "$repo/stubs"
  cp "$SCRIPTS/bundle-app.sh" "$repo/apps/conn-gpui/scripts/bundle-app.sh"
  for profile in debug release; do
    mkdir -p "$repo/apps/conn-gpui/target/$profile"
    printf '#!/bin/sh\n' > "$repo/apps/conn-gpui/target/$profile/conn-app"
    chmod +x "$repo/apps/conn-gpui/target/$profile/conn-app"
  done
  # Stub cargo: records its args and cwd; with STUB_CARGO_CREATES=1 it writes the binary where
  # the real `cargo build -p conn-browser-panel-spike [--release]` would.
  cat > "$repo/stubs/cargo" <<'STUB'
#!/usr/bin/env bash
echo "$PWD|$*" >> "$STUB_CARGO_LOG"
if [[ "${STUB_CARGO_CREATES:-0}" == "1" ]]; then
  profile=debug
  [[ " $* " == *" --release "* ]] && profile=release
  mkdir -p "$PWD/target/$profile"
  printf '#!/bin/sh\n' > "$PWD/target/$profile/conn-browser-panel"
  chmod +x "$PWD/target/$profile/conn-browser-panel"
fi
STUB
  printf '#!/bin/sh\nexit 0\n' > "$repo/stubs/codesign"
  printf '#!/bin/sh\nexit 0\n' > "$repo/stubs/security"
  chmod +x "$repo/stubs/"*
  echo "$repo"
}

run_bundle() {
  local repo="$1" profile="$2" creates="$3"
  env -u CARGO_TARGET_DIR PATH="$repo/stubs:$PATH" STUB_CARGO_LOG="$repo/cargo.log" \
    STUB_CARGO_CREATES="$creates" CONN_DEV_SIGNING_IDENTITY=- \
    "$repo/apps/conn-gpui/scripts/bundle-app.sh" "$profile" > "$repo/out.log" 2>&1
}

for profile in debug release; do
  want_args="build -p conn-browser-panel-spike"
  [[ "$profile" == "release" ]] && want_args+=" --release"

  # Missing binary after the build step: bundle-app.sh must exit non-zero, never skip.
  repo="$(setup "missing-$profile")"
  if run_bundle "$repo" "$profile" 0; then
    fail "$profile: bundle-app.sh succeeded without conn-browser-panel"
  elif ! grep -q "missing conn-browser-panel ($profile)" "$repo/out.log"; then
    fail "$profile: no clear missing-binary message: $(cat "$repo/out.log")"
  fi
  if [[ "$(cat "$repo/cargo.log" 2>/dev/null)" != "$repo|$want_args" ]]; then
    fail "$profile: expected cargo '$want_args' from repo root, got: $(cat "$repo/cargo.log" 2>/dev/null)"
  fi

  # Build step produces the binary: it lands in the bundle.
  repo="$(setup "present-$profile")"
  if ! run_bundle "$repo" "$profile" 1; then
    fail "$profile: bundle-app.sh failed with conn-browser-panel built: $(cat "$repo/out.log")"
  elif [[ ! -x "$repo/apps/conn-gpui/target/$profile/Conn GPUI.app/Contents/MacOS/conn-browser-panel" ]]; then
    fail "$profile: conn-browser-panel not copied into the bundle"
  fi
done

if [[ "$FAILURES" -gt 0 ]]; then
  echo "$FAILURES bundle-app.sh check(s) failed" >&2
  exit 1
fi
echo "bundle-app.sh checks passed"
