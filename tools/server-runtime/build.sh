#!/usr/bin/env bash
# Builds the fork's headless server archive for this node: Linux x64, or Windows x64 under Git
# Bash. Run it from a checkout of the fork (a fleet workspace); see README.md.
#
#   bash tools/server-runtime/build.sh [--version <v>] [--out <dir>] [--resource-monitor-dir <dir>]
#
# Prints `ARCHIVE <path>` and writes `<archive stem>.json` ({version, commit}) next to it.
set -euo pipefail

ROOT=$(git rev-parse --show-toplevel)
cd "$ROOT"
VERSION=""
OUT=$ROOT/release-cli
RESOURCE_MONITOR=""
while [ $# -gt 0 ]; do
  case "$1" in
    --version) VERSION=$2; shift ;;
    --out) OUT=$2; shift ;;
    --resource-monitor-dir) RESOURCE_MONITOR=$2; shift ;;
    *) echo "unknown argument $1" >&2; exit 64 ;;
  esac
  shift
done
[ -n "$VERSION" ] || VERSION=$(bash tools/server-runtime/version.sh)
COMMIT=$(git rev-parse HEAD)

case "$(uname -s)" in
  Linux) PLATFORM=linux; RM_KEY=linux-x64 ;;
  MINGW* | MSYS* | CYGWIN*) PLATFORM=win; RM_KEY=win32-x64 ;;
  *) echo "unsupported build host $(uname -s)" >&2; exit 69 ;;
esac
echo "building t3 $VERSION ($PLATFORM-x64) from $(git rev-parse --short HEAD)"

# The single executable needs the exact Node from package.json engines: from the global vp where
# it has `vp env` (Linux nodes), else nodejs.org's build, checked against its SHASUMS256.
NODE_VERSION=$(node -p 'require("./package.json").engines.node')
if NODE_BIN=$(vp env exec --node "$NODE_VERSION" node -p 'process.execPath' 2>/dev/null | tail -1) && [ -n "$NODE_BIN" ]; then
  NODE_DIR=$(dirname "$NODE_BIN")
else
  if [ "$PLATFORM" = win ]; then dist=node-v$NODE_VERSION-win-x64 ext=zip; else dist=node-v$NODE_VERSION-linux-x64 ext=tar.xz; fi
  cache=${XDG_CACHE_HOME:-$HOME/.cache}/t3-server-build
  if [ ! -x "$cache/$dist/node" ] && [ ! -x "$cache/$dist/bin/node" ]; then
    mkdir -p "$cache"
    base=https://nodejs.org/dist/v$NODE_VERSION
    curl -fsSL -o "$cache/$dist.$ext" "$base/$dist.$ext"
    (cd "$cache" && curl -fsSL "$base/SHASUMS256.txt" | grep " $dist.$ext\$" | sha256sum -c - >/dev/null)
    if [ "$ext" = zip ]; then (cd "$cache" && /c/Windows/System32/tar.exe -xf "$dist.zip"); else tar -xJf "$cache/$dist.tar.xz" -C "$cache"; fi
    rm "$cache/$dist.$ext"
  fi
  NODE_DIR=$cache/$dist
  [ -x "$NODE_DIR/bin/node" ] && NODE_DIR=$NODE_DIR/bin
fi
PATH="$NODE_DIR:$PATH"
export PATH
[ "$(node --version)" = "v$NODE_VERSION" ] || { echo "node $NODE_VERSION not active" >&2; exit 69; }

# The Linux archive ships libatomic and points t3's RUNPATH at it with patchelf.
if [ "$PLATFORM" = linux ] && ! command -v patchelf >/dev/null; then
  tools=${XDG_CACHE_HOME:-$HOME/.cache}/t3-server-build/patchelf-0.18.0
  if [ ! -x "$tools/bin/patchelf" ]; then
    mkdir -p "$tools"
    curl -fsSL -o "$tools.tgz" https://github.com/NixOS/patchelf/releases/download/0.18.0/patchelf-0.18.0-x86_64.tar.gz
    echo "ce84f2447fb7a8679e58bc54a20dc2b01b37b5802e12c57eece772a6f14bf3f0  $tools.tgz" | sha256sum -c - >/dev/null
    tar -xzf "$tools.tgz" -C "$tools" && rm "$tools.tgz"
  fi
  PATH="$tools/bin:$PATH"
fi

# No Rust build of the monitor here: reuse the one of the runtime installed for this user, else
# (fleet jobs run as the user fleet, which has no T3) the one in the newest fork release that has
# this platform's archive, fetched with the job's GH_TOKEN.
t3home=${T3CODE_HOME:-$HOME/.t3}
if [ -z "$RESOURCE_MONITOR" ] && [ -f "$t3home/runtime/service-state.json" ]; then
  active=$(node -p 'require(process.argv[1]).activeVersion' "$t3home/runtime/service-state.json")
  RESOURCE_MONITOR=$t3home/runtime/versions/$active/resource-monitor
fi
rm_fetch=""
if [ -z "$RESOURCE_MONITOR" ] || [ ! -d "$RESOURCE_MONITOR/$RM_KEY" ]; then
  [ -n "${GH_TOKEN:-}" ] || { echo "no T3 runtime for $(id -un) and no GH_TOKEN to take the resource monitor from a release" >&2; exit 66; }
  rm_fetch=$(mktemp -d)
  # The REST release list can answer [] for this repo; GraphQL lists the tags, REST gives each one's assets.
  api() { curl -fsSL -H "Authorization: Bearer $GH_TOKEN" "$@"; }
  asset=""
  for tag in $(api -X POST https://api.github.com/graphql -d '{"query":"{repository(owner:\"gils-studio\",name:\"t3code\"){releases(first:20,orderBy:{field:CREATED_AT,direction:DESC}){nodes{tagName isDraft}}}}"}' |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).data.repository.releases.nodes.filter(n=>!n.isDraft).map(n=>n.tagName).join(" ")))'); do
    # A draft has no release by tag (404); a release still uploading may lack the archive.
    asset=$( (api "https://api.github.com/repos/gils-studio/t3code/releases/tags/$tag" || echo '{"assets":[]}') |
      node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const a=JSON.parse(s).assets.find(a=>a.name.endsWith("-"+process.argv[1]+(process.argv[1].startsWith("win")?".zip":".tar.gz")));if(a)console.log(a.url+" "+a.name)})' "$RM_KEY")
    [ -n "$asset" ] && break
  done
  [ -n "$asset" ] || { echo "no fork release with a $RM_KEY archive to take the resource monitor from" >&2; exit 66; }
  echo "resource monitor from ${asset#* }"
  curl -fsSL -H "Authorization: Bearer $GH_TOKEN" -H 'Accept: application/octet-stream' -o "$rm_fetch/${asset#* }" "${asset%% *}"
  if [ "$PLATFORM" = win ]; then (cd "$rm_fetch" && /c/Windows/System32/tar.exe -xf "${asset#* }"); else tar -xzf "$rm_fetch/${asset#* }" -C "$rm_fetch"; fi
  RESOURCE_MONITOR=$(find "$rm_fetch" -mindepth 2 -maxdepth 2 -type d -name resource-monitor | head -1)
fi
[ -d "$RESOURCE_MONITOR/$RM_KEY" ] || { echo "no resource monitor in $RESOURCE_MONITOR/$RM_KEY" >&2; exit 66; }
rm_stage=$(mktemp -d)
cp -r "$RESOURCE_MONITOR/$RM_KEY" "$rm_stage/"

# Release builds stamp the version into the manifests; put them back afterwards.
restore() { git checkout -q -- $(git diff --name-only -- '*package.json') 2>/dev/null || true; rm -rf "$rm_stage" ${rm_fetch:+"$rm_fetch"}; }
trap restore EXIT

# vp's nested tasks start the vp on PATH, which refuses a workspace of another vite-plus version;
# install the workspace's into the npm prefix of the engines Node first on PATH.
want=$(sed -n 's/^ *vite-plus: *"\{0,1\}\([0-9][^"]*\)"\{0,1\} *$/\1/p' pnpm-workspace.yaml | head -1)
if [ -n "$want" ] && [ "$(vp --version 2>/dev/null | head -1)" != "vp v$want" ]; then
  npm i -g "vite-plus@$want" >/dev/null
fi
vp i
node scripts/update-release-package-versions.ts "$VERSION"

# T3 Connect's public config, as upstream's releases bake it in (see tools/windows-desktop).
export T3CODE_RELAY_URL=${T3CODE_RELAY_URL:-https://relay.t3.codes}
export T3CODE_CLERK_PUBLISHABLE_KEY=${T3CODE_CLERK_PUBLISHABLE_KEY:-pk_live_Y2xlcmsudDMuY29kZXMk}
export T3CODE_CLERK_CLI_OAUTH_CLIENT_ID=${T3CODE_CLERK_CLI_OAUTH_CLIENT_ID:-hzxSgY2cH10sDU2r}
export T3CODE_CLERK_JWT_TEMPLATE=${T3CODE_CLERK_JWT_TEMPLATE:-t3-relay}
export APP_VERSION=$VERSION

vp run --filter t3 build
node scripts/apply-web-brand-assets.ts production apps/server/dist/client
node apps/server/scripts/cli.ts build-exe
mkdir -p "$OUT"
node scripts/build-cli-archive.ts --platform "$PLATFORM" --arch x64 --version "$VERSION" \
  --resource-monitor-dir "$rm_stage" --output-dir "$OUT"

ext=$([ "$PLATFORM" = win ] && echo zip || echo tar.gz)
# build-cli-archive names it after node's platform key: t3-<version>-linux-x64 / -win32-x64.
archive=$OUT/t3-$VERSION-$RM_KEY.$ext
[ -f "$archive" ] || { echo "build-cli-archive wrote no $archive" >&2; exit 70; }
smoke_archive=$archive
if [ "$PLATFORM" = win ]; then smoke_archive=$(cygpath -w "$archive"); fi
node scripts/smoke-cli-archive.ts --archive "$smoke_archive" --expect-version "$VERSION"
printf '{"version":"%s","commit":"%s"}\n' "$VERSION" "$COMMIT" >"$OUT/t3-$VERSION-$RM_KEY.json"
echo "ARCHIVE $archive"
