#!/usr/bin/env bash
# Checks that bundle-app.sh builds `conn-browser-panel` for the chosen profile and fails when the
# binary is still missing, that it stages a fixture list of two web panels through stage-panels.sh
# into `Contents/Resources/panels` (test-stage-panels.sh covers the helper itself), and that a
# failed build leaves an existing bundle as it was. Runs bundle-app.sh in a scratch tree with stub
# `cargo`, `bun`, `codesign` and `security`, so it needs no Rust build and no signing identity
# (runs on Linux CI too).
set -euo pipefail
SCRIPTS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

FAILURES=0
fail() {
  echo "FAIL: $*" >&2
  FAILURES=$((FAILURES + 1))
}

PINNED_BUN=1.4.3
# The stub bun's `-e` scripts (manifest reads, the atomic exchange) run on the real pinned Bun.
REAL_BUN="${CONN_BUN:-$(command -v bun || true)}"
if [[ -z "$REAL_BUN" || "$("$REAL_BUN" --version 2>/dev/null || true)" != "$PINNED_BUN" ]]; then
  echo "test-bundle-app.sh needs bun $PINNED_BUN; set CONN_BUN" >&2
  exit 1
fi
export REAL_BUN

# Scratch layout: <repo>/apps/conn-gpui/scripts/bundle-app.sh plus stubs on PATH.
setup() {
  local repo="$WORK/$1"
  mkdir -p "$repo/apps/conn-gpui/scripts" "$repo/stubs"
  cp "$SCRIPTS/bundle-app.sh" "$SCRIPTS/stage-panels.sh" "$repo/apps/conn-gpui/scripts/"
  mkdir -p "$repo/apps/conn-gpui/icons"
  : > "$repo/apps/conn-gpui/icons/Conn.icns"
  # Two fixture panels, independent of the production list: folder:id pairs.
  for pair in one:panel-one two:panel-two; do
    mkdir -p "$repo/apps/conn-gpui/panels/${pair%%:*}"
    printf '{ "name": "%s", "packageManager": "bun@%s" }\n' "${pair%%:*}" "$PINNED_BUN" \
      > "$repo/apps/conn-gpui/panels/${pair%%:*}/package.json"
    : > "$repo/apps/conn-gpui/panels/${pair%%:*}/bun.lock"
    printf '{ "id": "%s", "entry": "dist/index.html" }\n' "${pair#*:}" \
      > "$repo/apps/conn-gpui/panels/${pair%%:*}/conn-panel.json"
  done
  printf 'apps/conn-gpui/panels/one\napps/conn-gpui/panels/two\n' > "$repo/apps/conn-gpui/panels/bundled-panels.txt"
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
  # Stub bun: reports STUB_BUN_VERSION, records its args and cwd, and `run build` writes dist/.
  cat > "$repo/stubs/bun" <<'STUB'
#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then echo "$STUB_BUN_VERSION"; exit 0; fi
if [[ "$1" == "-e" ]]; then exec "$REAL_BUN" "$@"; fi
echo "$PWD|$*" >> "$STUB_BUN_LOG"
if [[ "$*" == "run build" ]]; then
  mkdir -p dist/assets
  printf '<!doctype html>' > dist/index.html
  printf '' > dist/assets/index.js
fi
STUB
  printf '#!/bin/sh\nexit 0\n' > "$repo/stubs/codesign"
  printf '#!/bin/sh\nexit 0\n' > "$repo/stubs/security"
  chmod +x "$repo/stubs/"*
  echo "$repo"
}

run_bundle() {
  local repo="$1" profile="$2" creates="$3" bun_version="${4:-$PINNED_BUN}"
  env -u CARGO_TARGET_DIR -u CONN_BUN PATH="$repo/stubs:$PATH" STUB_CARGO_LOG="$repo/cargo.log" \
    STUB_BUN_LOG="$repo/bun.log" STUB_BUN_VERSION="$bun_version" \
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

  # Both fixture panels land where conn-app looks, Contents/Resources/panels/<manifest id>.
  for pair in one:panel-one two:panel-two; do
    panel="$repo/apps/conn-gpui/target/$profile/Conn GPUI.app/Contents/Resources/panels/${pair#*:}"
    cmp -s "$panel/conn-panel.json" "$repo/apps/conn-gpui/panels/${pair%%:*}/conn-panel.json" \
      || fail "$profile: ${pair%%:*} manifest not staged at $panel"
    [[ -f "$panel/dist/index.html" ]] || fail "$profile: ${pair%%:*} entry not staged at $panel/dist"
  done
  want_bun="$repo/apps/conn-gpui/panels/one|install --frozen-lockfile
$repo/apps/conn-gpui/panels/one|run build
$repo/apps/conn-gpui/panels/two|install --frozen-lockfile
$repo/apps/conn-gpui/panels/two|run build"
  if [[ "$(cat "$repo/bun.log" 2>/dev/null)" != "$want_bun" ]]; then
    fail "$profile: expected frozen bun install + build per panel, got: $(cat "$repo/bun.log" 2>/dev/null)"
  fi

  # Rebuilding over that working bundle with a failing browser-helper build changes nothing.
  app="$repo/apps/conn-gpui/target/$profile/Conn GPUI.app"
  rm -rf "$WORK/before-$profile"
  cp -R "$app" "$WORK/before-$profile"
  printf '#!/bin/sh\necho new\n' > "$repo/apps/conn-gpui/target/$profile/conn-app"
  rm -f "$repo/target/$profile/conn-browser-panel"
  if run_bundle "$repo" "$profile" 0; then
    fail "$profile: rebuild succeeded without conn-browser-panel"
  elif ! diff -r "$WORK/before-$profile" "$app" > "$repo/diff.log" 2>&1 \
    || grep -q new "$app/Contents/MacOS/conn-app"; then
    fail "$profile: a failed rebuild changed the working bundle: $(cat "$repo/diff.log")"
  fi

  # A different bun than the pinned one must stop the bundle rather than build unpinned assets.
  repo="$(setup "wrong-bun-$profile")"
  if run_bundle "$repo" "$profile" 1 "0.0.1"; then
    fail "$profile: bundle-app.sh succeeded with an unpinned bun"
  elif ! grep -q "needs bun $PINNED_BUN (found 0.0.1)" "$repo/out.log"; then
    fail "$profile: no clear bun pin message: $(cat "$repo/out.log")"
  elif [[ -e "$repo/apps/conn-gpui/target/$profile/Conn GPUI.app/Contents/MacOS" || -s "$repo/cargo.log" ]]; then
    fail "$profile: bundle-app.sh changed the bundle before the panel build failed"
  fi
done

if [[ "$FAILURES" -gt 0 ]]; then
  echo "$FAILURES bundle-app.sh check(s) failed" >&2
  exit 1
fi
echo "bundle-app.sh checks passed"
