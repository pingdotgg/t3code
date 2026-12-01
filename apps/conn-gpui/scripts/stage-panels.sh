#!/usr/bin/env bash
# Builds every web panel in apps/conn-gpui/panels/bundled-panels.txt and stages it at <dest>/<manifest id>
# (conn-panel.json plus dist/). Each panel builds with the Bun its package.json pins, from its
# bun.lock (frozen). `--publish` copies an already staged tree into an app bundle. Either way the
# new tree is built beside <dest> and exchanged with it in one atomic rename, so <dest> always
# holds a complete tree, the old one or the new one, even if this script is killed.
#
#   scripts/stage-panels.sh <dest>                   # build into a cache, e.g. target/debug/bundled-panels
#   scripts/stage-panels.sh --publish <src> <dest>   # e.g. into "Conn GPUI.app/Contents/Resources/panels"
#
# Set CONN_BUN to a Bun binary when `bun` on PATH is not the pinned version.
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
LIST="$REPO_ROOT/apps/conn-gpui/panels/bundled-panels.txt"
BUN_BIN="${CONN_BUN:-bun}"

die() {
  echo "stage-panels: $*" >&2
  exit 1
}

PUBLISH_SRC=""
if [[ "${1:-}" == "--publish" ]]; then
  PUBLISH_SRC="${2:?usage: stage-panels.sh --publish <src> <dest>}"
  shift 2
fi
DEST="${1:?usage: stage-panels.sh [--publish <src>] <dest>}"
DEST="${DEST%/}"
STAGING=""
trap '[[ -z "$STAGING" ]] || rm -rf "$STAGING"' EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
trap 'exit 129' HUP

mkdir -p "$(dirname "$DEST")"
STAGING="$(mktemp -d "$(dirname "$DEST")/.panels-staging.XXXXXX")"

# Atomically puts <new> at <dest>: exchanges the two when <dest> exists (renameat2 RENAME_EXCHANGE
# on Linux, renameatx_np RENAME_SWAP on macOS), else renames without replacing. On any failure
# <dest> is untouched; there is no fallback that empties it.
swap_into_place() {
  "$BUN_BIN" -e '
    const { dlopen, FFIType } = require("bun:ffi");
    const fs = require("fs");
    const [from, to] = process.argv.slice(-2);
    const darwin = process.platform === "darwin";
    if (!darwin && process.platform !== "linux") { console.error(`no atomic exchange on ${process.platform}`); process.exit(1); }
    const name = darwin ? "renameatx_np" : "renameat2";
    const { symbols } = dlopen(darwin ? "libSystem.B.dylib" : "libc.so.6", {
      [name]: { args: [FFIType.i32, FFIType.cstring, FFIType.i32, FFIType.cstring, FFIType.u32], returns: FFIType.i32 },
    });
    let exists = true;
    try { fs.lstatSync(to); } catch { exists = false; }
    const flag = exists ? 2 : darwin ? 4 : 1; // RENAME_SWAP / RENAME_EXCHANGE, else RENAME_EXCL / RENAME_NOREPLACE
    const at = darwin ? -2 : -100; // AT_FDCWD
    const c = (p) => Buffer.from(`${p}\0`);
    if (symbols[name](at, c(from), at, c(to), flag) !== 0) { console.error(`${name} failed for ${to}`); process.exit(1); }
  ' "$1" "$2" < /dev/null
}

# Swaps the finished $STAGING in for $DEST, readable by every account (the app may run as another).
# Afterwards $STAGING holds the previous tree, which the EXIT trap removes.
publish() {
  chmod -R u+rwX,go+rX,go-w "$STAGING"
  swap_into_place "$STAGING" "$DEST" || die "could not publish $DEST; it is unchanged"
}

# Reads the conn-panel.json in <dir>, the exact bytes that ship, the way conn-app's add-on loader
# does: raw id `^[a-z0-9][a-z0-9-]{0,47}$`; entry trimmed, no NUL or backslash, relative, no `..`,
# `.` and empty segments dropped; it must resolve to a regular file inside <dir>, symlinks included.
# Prints the id only.
read_manifest() {
  "$BUN_BIN" -e '
    const fs = require("fs");
    const path = require("path");
    const fail = (m) => { console.error(m); process.exit(1); };
    const dir = process.argv.at(-1);
    let m;
    try { m = JSON.parse(fs.readFileSync(path.join(dir, "conn-panel.json"), "utf8")); }
    catch (e) { fail(`invalid conn-panel.json: ${e.message}`); }
    if (typeof m?.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(m.id))
      fail(`invalid id ${JSON.stringify(m?.id)}`);
    const raw = typeof m.entry === "string" ? m.entry.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "") : "";
    if (!raw) fail("no entry");
    if (raw.includes("\0") || raw.includes("\\")) fail(`entry ${JSON.stringify(raw)} contains illegal characters`);
    if (raw.startsWith("/")) fail(`entry ${JSON.stringify(raw)} must be relative`);
    const parts = raw.split("/").filter((p) => p !== "" && p !== ".");
    if (parts.includes("..")) fail(`entry ${JSON.stringify(raw)} leaves the panel folder`);
    if (!parts.length) fail("entry must reference a file");
    const root = fs.realpathSync(dir);
    let real;
    try { real = fs.realpathSync(path.join(root, ...parts)); } catch { fail(`entry ${JSON.stringify(parts.join("/"))} does not exist`); }
    if (!real.startsWith(root + path.sep) || !fs.statSync(real).isFile())
      fail(`entry ${JSON.stringify(parts.join("/"))} is not a file inside the panel`);
    console.log(m.id);
  ' "$1" < /dev/null
}

if [[ -n "$PUBLISH_SRC" ]]; then
  [[ -d "$PUBLISH_SRC" && -r "$PUBLISH_SRC" && -x "$PUBLISH_SRC" ]] \
    || die "no staged panels to publish at $PUBLISH_SRC"
  cp -R "$PUBLISH_SRC/." "$STAGING/" || die "could not copy $PUBLISH_SRC"
  publish
  exit 0
fi

[[ -f "$LIST" ]] || die "missing panel list $LIST"
# The list reads on its own descriptor, and builds get no stdin, so no build eats later lines.
exec 3< "$LIST"
while IFS= read -r line <&3 || [[ -n "$line" ]]; do
  folder="${line%%#*}"
  folder="$(echo "$folder" | xargs)"
  [[ -n "$folder" ]] || continue
  src="$REPO_ROOT/$folder"
  [[ -f "$src/package.json" ]] || die "$folder needs package.json"
  [[ -f "$src/bun.lock" ]] || die "$folder has no bun.lock"

  pinned="$(sed -n 's/.*"packageManager": *"bun@\([^"]*\)".*/\1/p' "$src/package.json")"
  found="$("$BUN_BIN" --version 2> /dev/null < /dev/null || true)"
  if [[ -z "$pinned" || "$found" != "$pinned" ]]; then
    die "$folder needs bun ${pinned:-<unpinned>} (found ${found:-none}); set CONN_BUN"
  fi
  (cd "$src" && "$BUN_BIN" install --frozen-lockfile && "$BUN_BIN" run build) < /dev/null \
    || die "failed to build $folder"

  # Copy what ships first, then validate that copy: a build may rewrite conn-panel.json.
  scratch="$STAGING/.package"
  rm -rf "$scratch"
  mkdir "$scratch"
  [[ -f "$src/conn-panel.json" ]] || die "$folder has no conn-panel.json after its build"
  cp "$src/conn-panel.json" "$scratch/conn-panel.json"
  [[ -d "$src/dist" ]] && cp -R "$src/dist" "$scratch/dist"
  id="$(read_manifest "$scratch")" || die "$folder does not ship a valid panel manifest and entry"
  [[ ! -e "$STAGING/$id" ]] || die "$folder repeats panel id '$id'"
  mv "$scratch" "$STAGING/$id"
done
exec 3<&-

publish
