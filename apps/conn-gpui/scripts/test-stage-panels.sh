#!/usr/bin/env bash
# Checks stage-panels.sh, the one routine that builds the bundled web panels for bundle-app.sh and
# dev-hot.sh and publishes them into a bundle. Fixture cases run with a stub `bun` whose `-e`
# scripts (manifest reads, the atomic directory exchange) run on the real pinned Bun; the stub can
# fail the exchange or SIGKILL the helper around it. The DX cases run dev-hot.sh and the dx
# codesign wrapper with stub `dx`, `cargo` and real codesign. It also builds and stages the real
# apps/conn-gpui/panels list. Needs Bun 1.4.3 (set CONN_BUN); runs on Linux and macOS.
set -euo pipefail
SCRIPTS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$SCRIPTS/../../.." && pwd)"
REAL_BUN="${CONN_BUN:-$(command -v bun || true)}"
if [[ -z "$REAL_BUN" || "$("$REAL_BUN" --version 2>/dev/null || true)" != 1.4.3 ]]; then
  echo "test-stage-panels.sh needs bun 1.4.3; set CONN_BUN" >&2
  exit 1
fi
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

FAILURES=0
fail() {
  echo "FAIL: $*" >&2
  FAILURES=$((FAILURES + 1))
}

# Writes a fixture panel at <root>/apps/conn-gpui/panels/<folder> with manifest id <id> pinning bun <version>.
panel() {
  local root="$1" folder="$2" id="$3" version="${4:-1.4.3}"
  mkdir -p "$root/apps/conn-gpui/panels/$folder"
  printf '{ "name": "%s", "private": true, "packageManager": "bun@%s" }\n' "$folder" "$version" \
    > "$root/apps/conn-gpui/panels/$folder/package.json"
  : > "$root/apps/conn-gpui/panels/$folder/bun.lock"
  printf '{ "id": "%s", "name": "%s", "entry": "dist/index.html" }\n' "$id" "$folder" \
    > "$root/apps/conn-gpui/panels/$folder/conn-panel.json"
}

# Scratch repo with the scripts, a stub bun, a stub mv and a panel list of the given folders.
setup() {
  local root="$WORK/$1"
  shift
  mkdir -p "$root/apps/conn-gpui/scripts/dx-codesign" "$root/stubs" "$root/apps/conn-gpui/panels"
  cp "$SCRIPTS/stage-panels.sh" "$SCRIPTS/dev-hot.sh" "$root/apps/conn-gpui/scripts/"
  cp "$SCRIPTS/dx-codesign/codesign" "$root/apps/conn-gpui/scripts/dx-codesign/codesign"
  {
    echo "# fixture list"
    echo
    for folder in "$@"; do echo "apps/conn-gpui/panels/$folder  # one panel"; done
  } > "$root/apps/conn-gpui/panels/bundled-panels.txt"
  # Stub bun: version 1.4.3, logs cwd and args. `-e` runs on the real Bun; STUB_SWAP=fail fails
  # the exchange, kill-before/kill-after SIGKILL the helper just before/after it. `install` drains
  # stdin, as a prompt would. `run build` writes dist/ unless FAIL_BUILD or NO_ENTRY exists, then
  # runs BUILD_HOOK if present.
  cat > "$root/stubs/bun" <<STUB
#!/usr/bin/env bash
REAL_BUN="$REAL_BUN"
STUB
  cat >> "$root/stubs/bun" <<'STUB'
if [[ "$1" == "--version" ]]; then echo 1.4.3; exit 0; fi
if [[ "$1" == "-e" ]]; then
  if [[ "$2" == *renameat* && -n "${STUB_SWAP:-}" ]]; then
    case "$STUB_SWAP" in
      fail) exit 1 ;;
      kill-before) kill -KILL "$PPID"; exit 1 ;;
      kill-after) "$REAL_BUN" "$@"; kill -KILL "$PPID"; exit 0 ;;
    esac
  fi
  exec "$REAL_BUN" "$@"
fi
echo "$PWD|$*" >> "$STUB_BUN_LOG"
[[ "$1" == "install" ]] && cat > /dev/null
if [[ "$*" == "run build" ]]; then
  [[ -e FAIL_BUILD ]] && exit 1
  [[ -e NO_ENTRY ]] && { mkdir -p dist; exit 0; }
  mkdir -p dist/assets
  printf '<!doctype html>' > dist/index.html
  printf '' > dist/assets/index.js
  [[ -e BUILD_HOOK ]] && bash BUILD_HOOK
fi
exit 0
STUB
  chmod +x "$root/stubs/"*
  echo "$root"
}

stage_env() {
  local root="$1"
  shift
  env -u CONN_BUN -u CONN_DX_PANELS PATH="$root/stubs:$PATH" STUB_BUN_LOG="$root/bun.log" \
    "$@"
}

stage() {
  local root="$1" dest="$2"
  (umask 077 && stage_env "$root" "$root/apps/conn-gpui/scripts/stage-panels.sh" "$dest") \
    < "$root/apps/conn-gpui/panels/bundled-panels.txt" > "$root/out.log" 2>&1
}

# An existing staged dir that a failed run must leave exactly as it was.
seed_previous() {
  mkdir -p "$1/old-panel"
  echo keep > "$1/old-panel/marker"
}

previous_intact() {
  local name="$1" dest="$2"
  [[ "$(cat "$dest/old-panel/marker" 2>/dev/null)" == keep && "$(ls -A "$dest")" == old-panel ]] \
    || fail "$name: the previous panels changed: $(ls -A "$dest" 2>&1)"
  if compgen -G "$(dirname "$dest")/.panels-*" > /dev/null; then
    fail "$name: left $(cd "$(dirname "$dest")" && ls -d .panels-*) behind"
  fi
}

expect_untouched() {
  local name="$1" root="$2" dest="$3" message="$4"
  if stage "$root" "$dest"; then
    fail "$name: stage-panels.sh succeeded"
  elif ! grep -qF -- "$message" "$root/out.log"; then
    fail "$name: expected '$message', got: $(cat "$root/out.log")"
  fi
  previous_intact "$name" "$dest"
}

# Every file and directory is readable, and every directory traversable, by other accounts.
world_readable() {
  [[ -z "$(find "$1" \( -type d ! -perm -005 \) -o \( -type f ! -perm -004 \))" ]]
}

# Every listed panel lands at <dest>/<manifest id>; a stale panel disappears. The list arrives on
# stdin too, and stub `install` drains stdin, so a build that ate the list would drop beta.
root="$(setup stages alpha beta)"
panel "$root" alpha alpha-panel
panel "$root" beta beta
dest="$root/App.app/Contents/Resources/panels"
seed_previous "$dest"
if ! stage "$root" "$dest"; then
  fail "stages: stage-panels.sh failed: $(cat "$root/out.log")"
else
  for pair in alpha:alpha-panel beta:beta; do
    folder="${pair%%:*}" id="${pair#*:}"
    cmp -s "$dest/$id/conn-panel.json" "$root/apps/conn-gpui/panels/$folder/conn-panel.json" \
      || fail "stages: $folder manifest not at $dest/$id"
    [[ -f "$dest/$id/dist/index.html" && -f "$dest/$id/dist/assets/index.js" ]] \
      || fail "stages: $folder dist not at $dest/$id/dist"
  done
  [[ "$(ls -A "$dest" | sort | xargs)" == "alpha-panel beta" ]] \
    || fail "stages: expected only alpha-panel and beta, got: $(ls -A "$dest" | xargs)"
  world_readable "$dest" || fail "stages: staged panels are not readable by every account"
  want="$root/apps/conn-gpui/panels/alpha|install --frozen-lockfile
$root/apps/conn-gpui/panels/alpha|run build
$root/apps/conn-gpui/panels/beta|install --frozen-lockfile
$root/apps/conn-gpui/panels/beta|run build"
  [[ "$(cat "$root/bun.log")" == "$want" ]] \
    || fail "stages: expected frozen install + build per panel, got: $(cat "$root/bun.log")"
  compgen -G "$dest/../.panels-*" > /dev/null && fail "stages: left staging directories behind"
fi

# Entries normalize as conn-app's loader does: trimmed, `./` dropped, `..` inside a name is fine.
root="$(setup entries alpha beta)"
panel "$root" alpha alpha
panel "$root" beta beta
printf '{ "id": "alpha", "entry": "  ./dist//main.html " }\n' > "$root/apps/conn-gpui/panels/alpha/conn-panel.json"
printf '{ "id": "beta", "entry": "dist/main..html" }\n' > "$root/apps/conn-gpui/panels/beta/conn-panel.json"
echo 'printf x > dist/main.html; printf x > dist/main..html' > "$root/apps/conn-gpui/panels/alpha/BUILD_HOOK"
cp "$root/apps/conn-gpui/panels/alpha/BUILD_HOOK" "$root/apps/conn-gpui/panels/beta/BUILD_HOOK"
if ! stage "$root" "$root/panels"; then
  fail "entries: valid entries rejected: $(cat "$root/out.log")"
fi

# Any failing panel stops the run and leaves the previous panels in place.
root="$(setup wrong-bun alpha beta)"
panel "$root" alpha alpha
panel "$root" beta beta 1.0.0
seed_previous "$root/panels"
expect_untouched wrong-bun "$root" "$root/panels" "apps/conn-gpui/panels/beta needs bun 1.0.0 (found 1.4.3)"

root="$(setup unpinned alpha)"
panel "$root" alpha alpha
printf '{ "name": "alpha" }\n' > "$root/apps/conn-gpui/panels/alpha/package.json"
seed_previous "$root/panels"
expect_untouched unpinned "$root" "$root/panels" "needs bun <unpinned>"

# `bun install --frozen-lockfile` accepts a missing lockfile, so staging must refuse it.
root="$(setup no-lock alpha beta)"
panel "$root" alpha alpha
panel "$root" beta beta
rm "$root/apps/conn-gpui/panels/beta/bun.lock"
seed_previous "$root/panels"
expect_untouched no-lock "$root" "$root/panels" "apps/conn-gpui/panels/beta has no bun.lock"

root="$(setup build-fails alpha beta)"
panel "$root" alpha alpha
panel "$root" beta beta
touch "$root/apps/conn-gpui/panels/beta/FAIL_BUILD"
seed_previous "$root/panels"
expect_untouched build-fails "$root" "$root/panels" "failed to build apps/conn-gpui/panels/beta"

root="$(setup no-entry alpha)"
panel "$root" alpha alpha
touch "$root/apps/conn-gpui/panels/alpha/NO_ENTRY"
seed_previous "$root/panels"
expect_untouched no-entry "$root" "$root/panels" 'entry "dist/index.html" does not exist'

root="$(setup duplicate-id alpha beta)"
panel "$root" alpha same
panel "$root" beta same
seed_previous "$root/panels"
expect_untouched duplicate-id "$root" "$root/panels" "repeats panel id 'same'"

# Raw manifest ids and entries the native loader would refuse, or that leave the staged panel.
bad_manifest() {
  local name="$1" json="$2" hook="${3:-}"
  root="$(setup "$name" alpha)"
  panel "$root" alpha alpha
  printf '%s\n' "$json" > "$root/apps/conn-gpui/panels/alpha/conn-panel.json"
  [[ -z "$hook" ]] || echo "$hook" > "$root/apps/conn-gpui/panels/alpha/BUILD_HOOK"
  seed_previous "$root/panels"
  expect_untouched "$name" "$root" "$root/panels" "apps/conn-gpui/panels/alpha"
}
bad_manifest id-escape '{ "id": "../Escape", "entry": "dist/index.html" }'
bad_manifest id-newline '{ "id": "alpha\n", "entry": "dist/index.html" }'
bad_manifest id-embedded-newline '{ "id": "alpha\nbeta", "entry": "dist/index.html" }'
bad_manifest id-nul '{ "id": "alpha\u0000x", "entry": "dist/index.html" }'
bad_manifest id-padded '{ "id": " alpha", "entry": "dist/index.html" }'
bad_manifest id-not-string '{ "id": 7, "entry": "dist/index.html" }'
bad_manifest entry-backslash '{ "id": "alpha", "entry": "dist\\index.html" }'
bad_manifest entry-parent '{ "id": "alpha", "entry": "dist/../../index.html" }'
bad_manifest entry-absolute '{ "id": "alpha", "entry": "/dist/index.html" }'
bad_manifest entry-trailing-slash '{ "id": "alpha", "entry": "dist/" }'
bad_manifest entry-symlink-out '{ "id": "alpha", "entry": "dist/index.html" }' \
  'rm dist/index.html; ln -s /etc/hostname dist/index.html'
bad_manifest entry-dir-symlink-out '{ "id": "alpha", "entry": "dist/assets/index.js" }' \
  'rm -rf dist/assets; ln -s /etc dist/assets'
bad_manifest entry-dangling '{ "id": "alpha", "entry": "dist/index.html" }' \
  'rm dist/index.html; ln -s missing.html dist/index.html'

# The build may rewrite conn-panel.json; what ships is what gets validated and named.
root="$(setup regenerated alpha)"
panel "$root" alpha alpha
cat > "$root/apps/conn-gpui/panels/alpha/BUILD_HOOK" <<'HOOK'
printf x > dist/released.html
printf '{ "id": "released-panel", "entry": "dist/released.html" }\n' > conn-panel.json
HOOK
if ! stage "$root" "$root/panels"; then
  fail "regenerated: a valid rewritten manifest was rejected: $(cat "$root/out.log")"
elif ! grep -q released-panel "$root/panels/released-panel/conn-panel.json" 2>/dev/null \
  || [[ -e "$root/panels/alpha" ]]; then
  fail "regenerated: expected the rewritten manifest at released-panel, got: $(ls -A "$root/panels")"
fi
bad_manifest regenerated-missing-entry '{ "id": "alpha", "entry": "dist/index.html" }' \
  "printf '{ \"id\": \"released-panel\", \"entry\": \"dist/released.html\" }' > conn-panel.json"
bad_manifest regenerated-bad-id '{ "id": "alpha", "entry": "dist/index.html" }' \
  "printf '{ \"id\": \"Released\", \"entry\": \"dist/index.html\" }' > conn-panel.json"

# conn-app accepts an internal tab in an entry name; so does staging, on a real file.
root="$(setup tab-entry alpha)"
panel "$root" alpha alpha
printf '{ "id": "alpha", "entry": "dist/a\\tb.html" }\n' > "$root/apps/conn-gpui/panels/alpha/conn-panel.json"
printf 'printf x > "dist/a\tb.html"\n' > "$root/apps/conn-gpui/panels/alpha/BUILD_HOOK"
if ! stage "$root" "$root/panels"; then
  fail "tab-entry: an entry with an internal tab was rejected: $(cat "$root/out.log")"
elif [[ ! -f "$root/panels/alpha/dist/a"$'\t'"b.html" ]]; then
  fail "tab-entry: the tab-named entry was not staged"
fi

# Publication exchanges the new tree with the published one, so the published path always holds a
# complete tree. Exchange really swaps on this OS: after it, both trees exist at once.
root="$(setup exchange alpha)"
panel "$root" alpha alpha
seed_previous "$root/panels"
STUB_SWAP=kill-after stage "$root" "$root/panels" && fail "exchange: the helper was not killed"
[[ -f "$root/panels/alpha/dist/index.html" && ! -e "$root/panels/old-panel" ]] \
  || fail "exchange: the new tree is not at the published path: $(ls -A "$root/panels")"
old="$(cd "$root" && ls -d .panels-staging.* 2>/dev/null)"
[[ -n "$old" && "$(cat "$root/$old/old-panel/marker" 2>/dev/null)" == keep ]] \
  || fail "exchange: the previous tree was not swapped out whole"

# A persistent exchange failure or a SIGKILL before it leaves the previous tree published.
for mode in fail kill-before; do
  root="$(setup "publish-$mode" alpha)"
  panel "$root" alpha alpha
  seed_previous "$root/panels"
  STUB_SWAP="$mode" stage "$root" "$root/panels" && fail "publish-$mode: stage-panels.sh succeeded"
  [[ "$(cat "$root/panels/old-panel/marker" 2>/dev/null)" == keep && "$(ls -A "$root/panels")" == old-panel ]] \
    || fail "publish-$mode: the previous panels changed: $(ls -A "$root/panels" 2>&1)"
done

# A real permission error on the published directory's parent fails safely too.
root="$(setup publish-readonly alpha)"
panel "$root" alpha alpha
seed_previous "$root/out/panels"
echo "chmod 555 '$root/out'" > "$root/apps/conn-gpui/panels/alpha/BUILD_HOOK"
stage "$root" "$root/out/panels" && fail "publish-readonly: stage-panels.sh succeeded"
chmod 755 "$root/out"
[[ "$(ls -A "$root/out/panels")" == old-panel ]] \
  || fail "publish-readonly: the previous panels changed: $(ls -A "$root/out/panels")"

# First install: nothing published yet, a plain atomic rename.
root="$(setup first-install alpha)"
panel "$root" alpha alpha
stage "$root" "$root/new/panels" || fail "first-install: failed: $(cat "$root/out.log")"
[[ -f "$root/new/panels/alpha/dist/index.html" ]] || fail "first-install: nothing published"

# The dx codesign wrapper publishes the dev-hot cache before signing. A missing cache, a failed
# exchange or a SIGKILL before it fails the signing and leaves the bundle's previous panels whole.
wrapper_setup() {
  local root
  root="$(setup "$1" alpha)"
  mkdir -p "$root/B.app/Contents/MacOS" "$root/cache/alpha/dist"
  printf '#!/bin/sh\n' > "$root/B.app/Contents/MacOS/conn-app"
  seed_previous "$root/B.app/Contents/Resources/panels"
  echo '{}' > "$root/cache/alpha/conn-panel.json"
  echo x > "$root/cache/alpha/dist/index.html"
  chmod 700 "$root/cache" "$root/cache/alpha"
  cat > "$root/stubs/real-codesign" <<'STUB'
#!/usr/bin/env bash
echo "${@: -1}" >> "$STUB_SIGN_LOG"
STUB
  chmod +x "$root/stubs/real-codesign"
  echo "$root"
}

wrap_sign() {
  local root="$1" cache="$2"
  shift 2
  (umask 077 && stage_env "$root" STUB_SIGN_LOG="$root/sign.log" CONN_DX_PANELS="$cache" \
    CONN_DX_SIGN_BUNDLE="$root/B.app" CONN_DX_SIGN_IDENTITY=TESTID \
    CONN_DX_REAL_CODESIGN="$root/stubs/real-codesign" "$@" \
    "$root/apps/conn-gpui/scripts/dx-codesign/codesign" --force --sign TESTID "$root/B.app") \
    > "$root/out.log" 2>&1
}

root="$(wrapper_setup wrapper)"
if ! wrap_sign "$root" "$root/cache"; then
  fail "wrapper: signing failed: $(cat "$root/out.log")"
else
  [[ -f "$root/B.app/Contents/Resources/panels/alpha/dist/index.html" \
    && ! -e "$root/B.app/Contents/Resources/panels/old-panel" ]] \
    || fail "wrapper: cache not published into the bundle"
  world_readable "$root/B.app/Contents/Resources/panels" \
    || fail "wrapper: published panels are not readable by every account"
  [[ "$(wc -l < "$root/sign.log")" -eq 2 ]] || fail "wrapper: expected binary + bundle signatures"
fi

for name in missing fail kill-before; do
  root="$(wrapper_setup "wrapper-$name")"
  cache="$root/cache"
  [[ "$name" == missing ]] && cache="$root/no-such-cache"
  if wrap_sign "$root" "$cache" STUB_SWAP="$name"; then
    fail "wrapper-$name: signing succeeded"
  elif [[ -s "$root/sign.log" ]]; then
    fail "wrapper-$name: signed a bundle without its panels"
  fi
  panels="$root/B.app/Contents/Resources/panels"
  [[ "$(cat "$panels/old-panel/marker" 2>/dev/null)" == keep && "$(ls -A "$panels")" == old-panel ]] \
    || fail "wrapper-$name: the previous panels changed: $(ls -A "$panels" 2>&1)"
done

# DX: dev-hot.sh builds once before `dx serve`; the codesign wrapper publishes the panels into each
# rebuilt bundle before it signs, and a rebuild never runs Bun again.
dx_setup() {
  local root
  root="$(setup "$1" alpha)"
  panel "$root" alpha alpha
  # Stub dx: `serve` builds the bundle twice (start, then a full rebuild that wipes Resources) and
  # has `codesign` (the wrapper, first on PATH) sign it each time, as dx does before launching.
  cat > "$root/stubs/dx" <<'STUB'
#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then echo "dioxus 0.7.10"; exit 0; fi
echo "serve" >> "$STUB_DX_LOG"
bundle="$CONN_DX_SIGN_BUNDLE"
for _ in 1 2; do
  rm -rf "$bundle/Contents/Resources"
  mkdir -p "$bundle/Contents/MacOS"
  printf '#!/bin/sh\n' > "$bundle/Contents/MacOS/conn-app"
  codesign --force --sign "$CONN_DX_SIGN_IDENTITY" "$bundle" || exit 1
done
STUB
  # Stub real codesign: records each target and whether the panel was sealed in at signing time.
  cat > "$root/stubs/real-codesign" <<'STUB'
#!/usr/bin/env bash
target="${@: -1}"
state=binary
if [[ -d "$target" ]]; then
  state=missing
  [[ -f "$target/Contents/Resources/panels/alpha/dist/index.html" ]] && state=staged
fi
echo "$(basename "$target")|$state" >> "$STUB_SIGN_LOG"
STUB
  printf '#!/bin/sh\necho cargo >> "$STUB_CARGO_LOG"\nexit "${STUB_CARGO_FAIL:-0}"\n' > "$root/stubs/cargo"
  chmod +x "$root/stubs/"*
  mkdir -p "$root/Applications"
  echo "$root"
}

dev_hot() {
  local root="$1"
  shift
  stage_env "$root" STUB_DX_LOG="$root/dx.log" STUB_SIGN_LOG="$root/sign.log" \
    STUB_CARGO_LOG="$root/cargo.log" DX_BIN="$root/stubs/dx" \
    CONN_DX_REAL_CODESIGN="$root/stubs/real-codesign" CONN_DEV_SIGNING_IDENTITY=TESTID \
    CONN_DEV_APP_INSTALL_PATH="$root/Applications/Conn.app" "$@" \
    "$root/apps/conn-gpui/scripts/dev-hot.sh" --live < /dev/null > "$root/out.log" 2>&1
}

root="$(dx_setup dx)"
if ! dev_hot "$root"; then
  fail "dx: dev-hot.sh failed: $(cat "$root/out.log")"
else
  installed="$root/Applications/Conn.app/Contents/Resources/panels/alpha"
  cmp -s "$installed/conn-panel.json" "$root/apps/conn-gpui/panels/alpha/conn-panel.json" \
    || fail "dx: panel manifest not in the installed dev app"
  [[ "$(grep -c 'run build' "$root/bun.log")" == 1 ]] \
    || fail "dx: expected one panel build for two dx builds, got: $(cat "$root/bun.log")"
  want="conn-app|binary
Conn.app|staged
conn-app|binary
Conn.app|staged"
  [[ "$(cat "$root/sign.log")" == "$want" ]] \
    || fail "dx: expected both builds signed with the panel staged, got: $(cat "$root/sign.log")"
fi

# A failed panel or browser-helper build stops dev-hot before it relinks or touches the live app.
for case in panel cargo; do
  root="$(dx_setup "dx-$case-fails")"
  extra=()
  want="failed to build apps/conn-gpui/panels/alpha"
  if [[ "$case" == panel ]]; then
    touch "$root/apps/conn-gpui/panels/alpha/FAIL_BUILD"
  else
    extra=(STUB_CARGO_FAIL=1)
    want=""
  fi
  mkdir -p "$root/Applications/Conn.app/Contents/Resources/panels/alpha" "$root/Applications/Old.app"
  echo keep > "$root/Applications/Conn.app/Contents/Resources/panels/alpha/marker"
  link="$root/apps/conn-gpui/target/dx/conn-app/debug/macos/ConnApp.app"
  mkdir -p "$(dirname "$link")"
  ln -s "$root/Applications/Old.app" "$link"
  if dev_hot "$root" ${extra[@]+"${extra[@]}"}; then
    fail "dx-$case-fails: dev-hot.sh succeeded with a failing build"
  elif [[ ! -s "$root/cargo.log" ]] || { [[ -n "$want" ]] && ! grep -qF "$want" "$root/out.log"; }; then
    fail "dx-$case-fails: failed for another reason: $(cat "$root/out.log")"
  elif [[ -s "$root/dx.log" || -s "$root/sign.log" ]]; then
    fail "dx-$case-fails: dx serve or codesign ran after the build failed"
  elif [[ "$(cat "$root/Applications/Conn.app/Contents/Resources/panels/alpha/marker")" != keep ]]; then
    fail "dx-$case-fails: the installed dev app changed"
  elif [[ "$(readlink "$link")" != "$root/Applications/Old.app" ]]; then
    fail "dx-$case-fails: the dev bundle link moved to $(readlink "$link")"
  fi
done

# Real Bun: build the real list with the real panels.
pinned="$(sed -n 's/.*"packageManager": *"bun@\([^"]*\)".*/\1/p' "$REPO/apps/conn-gpui/panels/api/package.json")"
if [[ "$("$REAL_BUN" --version 2>/dev/null || true)" == "$pinned" ]]; then
  dest="$WORK/real/Conn GPUI.app/Contents/Resources/panels"
  if ! CONN_BUN="$REAL_BUN" "$SCRIPTS/stage-panels.sh" "$dest" > "$WORK/real.log" 2>&1; then
    fail "real: stage-panels.sh failed: $(tail -20 "$WORK/real.log")"
  else
    cmp -s "$dest/api-addon/conn-panel.json" "$REPO/apps/conn-gpui/panels/api/conn-panel.json" \
      || fail "real: API Client manifest not staged at api-addon"
    grep -q '\./assets/' "$dest/api-addon/dist/index.html" 2>/dev/null \
      || fail "real: API Client dist/index.html missing or not relative to the panel"
    echo "real bun $pinned: staged $(ls "$dest" | xargs)"
  fi
else
  echo "SKIP real: bun $pinned not installed (set CONN_BUN)"
fi

if [[ "$FAILURES" -gt 0 ]]; then
  echo "$FAILURES stage-panels.sh check(s) failed" >&2
  exit 1
fi
echo "stage-panels.sh checks passed"
