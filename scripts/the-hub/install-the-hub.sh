#!/bin/bash
# Installs The Hub (the renamed TruHub) from its GitHub release and launches it, so that the
# new app can move the old install's data. TruSphere's RMM runs it (often as root) and the
# TruHub desktop app runs it from its Resources folder. It never moves data and never deletes
# the old app: The Hub does both on its first launch.
#
# Usage: install-the-hub.sh [--version X.Y.Z] [--legacy-pid PID] [--legacy-app PATH] [--no-launch]
#
# Environment overrides (for tests and dry runs):
#   THEHUB_REPO                 GitHub repository (Truly-Free-Inc/t3code)
#   THEHUB_ASSET_PREFIX         release asset prefix (TheHub)
#   THEHUB_EXPECTED_BUNDLE_ID   code-signing identifier of the new app (com.trulyfree.thehub)
#   THEHUB_EXPECTED_TEAM_ID     Apple Team ID to require when no legacy app is found
#   THEHUB_INSTALL_DIR          install folder instead of /Applications, ~/Applications or the
#                               legacy AppImage's folder
#   THEHUB_APP_NAME             installed bundle name on macOS (The Hub (Beta).app)
#   THEHUB_APPIMAGE_NAME        installed file name on Linux (TheHub-x86_64.AppImage)
set -euo pipefail

REPO="${THEHUB_REPO:-Truly-Free-Inc/t3code}"
ASSET_PREFIX="${THEHUB_ASSET_PREFIX:-TheHub}"
EXPECTED_BUNDLE_ID="${THEHUB_EXPECTED_BUNDLE_ID:-com.trulyfree.thehub}"
APP_NAME="${THEHUB_APP_NAME:-The Hub (Beta).app}"
APPIMAGE_NAME="${THEHUB_APPIMAGE_NAME:-TheHub-x86_64.AppImage}"
LEGACY_BUNDLE_ID="com.trulyfree.trucode"

version=""
legacy_pid=""
legacy_app=""
launch=1

say() { printf 'install-the-hub: %s\n' "$*" >&2; }
die() {
  printf 'install-the-hub: error: %s\n' "$*" >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --version) version="${2:-}"; shift 2 ;;
    --version=*) version="${1#*=}"; shift ;;
    --legacy-pid) legacy_pid="${2:-}"; shift 2 ;;
    --legacy-pid=*) legacy_pid="${1#*=}"; shift ;;
    --legacy-app) legacy_app="${2:-}"; shift 2 ;;
    --legacy-app=*) legacy_app="${1#*=}"; shift ;;
    --no-launch) launch=0; shift ;;
    -h | --help)
      sed -n '2,19p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) die "unknown argument: $1" ;;
  esac
done

version="${version#v}"
case "$version" in
  "" | [0-9]*.[0-9]*.[0-9]*) ;;
  *) die "--version must look like X.Y.Z, got: $version" ;;
esac
case "$legacy_pid" in
  "" | *[!0-9]*) [ -z "$legacy_pid" ] || die "--legacy-pid must be a number, got: $legacy_pid" ;;
esac
if [ -n "$legacy_app" ]; then
  [ -e "$legacy_app" ] || die "--legacy-app does not exist: $legacy_app"
  case "$legacy_app" in
    /*) ;;
    *) legacy_app="$(cd "$(dirname "$legacy_app")" && pwd)/$(basename "$legacy_app")" ;;
  esac
  legacy_app="${legacy_app%/}"
fi

for tool in curl openssl awk; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool is required"
done

work_dir="$(mktemp -d "${TMPDIR:-/tmp}/install-the-hub.XXXXXX")"
staged=""
trap 'rm -rf "$work_dir"; if [ -n "$staged" ]; then rm -rf "$staged"; fi' EXIT

fetch() { curl -fsSL --retry 3 --connect-timeout 20 -o "$2" "$1"; }

# Newest published release (not draft, not prerelease) with an asset named <prefix>-*. Splitting
# on JSON punctuation keeps this independent of the API's whitespace; tag_name precedes draft,
# prerelease and assets in every release object.
resolve_version() {
  local json="$work_dir/releases.json"
  fetch "https://api.github.com/repos/$REPO/releases?per_page=50" "$json" ||
    die "could not list releases of $REPO"
  tr ',{}[]' '\n' <"$json" | awk -v prefix="$ASSET_PREFIX-" '
    function flush() {
      if (tag != "" && draft == "false" && pre == "false" && has) {
        v = tag; sub(/^v/, "", v); split(v, p, /[.-]/)
        if (best == "" || p[1] + 0 > b[1] + 0 ||
            (p[1] + 0 == b[1] + 0 && (p[2] + 0 > b[2] + 0 ||
            (p[2] + 0 == b[2] + 0 && p[3] + 0 > b[3] + 0)))) {
          best = v; b[1] = p[1]; b[2] = p[2]; b[3] = p[3]
        }
      }
      tag = ""; draft = ""; pre = ""; has = 0
    }
    function value(line) { sub(/^[^:]*: */, "", line); gsub(/"/, "", line); return line }
    /^[ \t]*"tag_name":/ { flush(); tag = value($0); next }
    /^[ \t]*"draft":/ { draft = value($0); next }
    /^[ \t]*"prerelease":/ { pre = value($0); next }
    /^[ \t]*"name":/ { if (index(value($0), prefix) == 1) has = 1 }
    END { flush(); print best }
  '
}

# sha512 (base64) of one file in an electron-builder manifest.
manifest_sha512() {
  awk -v file="$2" '
    /^[ \t]*-[ \t]*url:/ { u = $0; sub(/^[^:]*: */, "", u); gsub(/["\047]/, "", u); hit = (u == file); next }
    hit && /^[ \t]*sha512:/ { s = $0; sub(/^[^:]*: */, "", s); gsub(/["\047]/, "", s); print s; exit }
  ' "$1"
}

sha512_base64() { openssl dgst -sha512 -binary "$1" | openssl base64 -A; }

download_verified() {
  local manifest_name="$1" file="$2" dest="$3" manifest expected actual
  manifest="$work_dir/$manifest_name"
  fetch "$base_url/$manifest_name" "$manifest" || die "could not download $manifest_name for v$version"
  expected="$(manifest_sha512 "$manifest" "$file")"
  [ -n "$expected" ] || die "$manifest_name for v$version does not list $file"
  if [ -f "$dest" ] && [ "$(sha512_base64 "$dest")" = "$expected" ]; then
    return 0
  fi
  say "downloading $file"
  fetch "$base_url/$file" "$dest" || die "could not download $file"
  actual="$(sha512_base64 "$dest")"
  [ "$actual" = "$expected" ] || die "sha512 mismatch for $file"
}

if [ -z "$version" ]; then
  version="$(resolve_version)"
  [ -n "$version" ] || die "no published release of $REPO has $ASSET_PREFIX-* assets yet"
fi
base_url="https://github.com/$REPO/releases/download/v$version"
say "installing $ASSET_PREFIX $version"

# ---------------------------------------------------------------- macOS

mac_team_id() {
  codesign -dv --verbose=2 "$1" 2>&1 | awk -F= '/^TeamIdentifier=/ { print $2; exit }'
}
mac_bundle_id() {
  /usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$1/Contents/Info.plist" 2>/dev/null || true
}
mac_bundle_version() {
  /usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$1/Contents/Info.plist" 2>/dev/null || true
}

console_user=""
console_uid=""
as_console_user() {
  if [ "$(id -u)" -eq 0 ]; then
    launchctl asuser "$console_uid" sudo -u "$console_user" "$@"
  else
    "$@"
  fi
}

legacy_running_pid() {
  as_console_user lsappinfo info -only pid -app "$LEGACY_BUNDLE_ID" 2>/dev/null |
    awk -F= '/pid/ { gsub(/[^0-9]/, "", $2); if ($2 != "") { print $2; exit } }'
}

find_legacy_app_mac() {
  local pid="$1" exe candidate home
  if [ -n "$pid" ]; then
    exe="$(ps -o comm= -p "$pid" 2>/dev/null || true)"
    case "$exe" in
      */Contents/MacOS/*) echo "${exe%%/Contents/MacOS/*}"; return 0 ;;
    esac
  fi
  home="$HOME"
  [ -z "$console_user" ] || home="$(dscl . -read "/Users/$console_user" NFSHomeDirectory 2>/dev/null | awk '{ print $2 }')"
  for candidate in /Applications/*.app "$home"/Applications/*.app; do
    [ -d "$candidate" ] || continue
    if [ "$(mac_bundle_id "$candidate")" = "$LEGACY_BUNDLE_ID" ]; then
      echo "$candidate"
      return 0
    fi
  done
  return 0
}

install_mac() {
  local arch zip extracted app_src expected_team team identifier install_dir target old running_pid waited
  if [ "$(id -u)" -eq 0 ]; then
    console_user="$(stat -f%Su /dev/console 2>/dev/null || true)"
    if [ -z "$console_user" ] || [ "$console_user" = "root" ] || [ "$console_user" = "loginwindow" ]; then
      console_user=""
      if [ "$launch" -eq 1 ]; then
        say "nobody is logged in; installing without launching"
        launch=0
      fi
    else
      console_uid="$(id -u "$console_user")"
    fi
  fi

  # A running TruHub is quit just before The Hub launches (never with --no-launch, which only
  # installs), so a failed download leaves it running.
  running_pid=""
  if [ -z "$legacy_pid" ] && [ "$launch" -eq 1 ]; then
    running_pid="$(legacy_running_pid || true)"
  fi
  [ -n "$legacy_app" ] || legacy_app="$(find_legacy_app_mac "${legacy_pid:-$running_pid}")"

  if [ -n "${THEHUB_INSTALL_DIR:-}" ]; then
    install_dir="$THEHUB_INSTALL_DIR"
  elif [ -w /Applications ]; then
    install_dir="/Applications"
  else
    install_dir="$HOME/Applications"
  fi
  mkdir -p "$install_dir" || die "could not create $install_dir"
  target="$install_dir/$APP_NAME"

  if [ -d "$target" ] && [ "$(mac_bundle_id "$target")" = "$EXPECTED_BUNDLE_ID" ] &&
    [ "$(mac_bundle_version "$target")" = "$version" ]; then
    say "$APP_NAME $version is already installed"
  else
    if [ -n "$legacy_app" ]; then
      expected_team="$(mac_team_id "$legacy_app")"
      [ -n "$expected_team" ] || die "could not read the Team ID of $legacy_app"
    else
      expected_team="${THEHUB_EXPECTED_TEAM_ID:-}"
      [ -n "$expected_team" ] || die "no TruHub app found; pass --legacy-app or set THEHUB_EXPECTED_TEAM_ID"
    fi
    case "$(uname -m)" in
      arm64) arch="arm64" ;;
      x86_64) arch="x64" ;;
      *) die "unsupported Mac architecture: $(uname -m)" ;;
    esac
    zip="$work_dir/$ASSET_PREFIX-$version-$arch.zip"
    download_verified latest-mac.yml "$ASSET_PREFIX-$version-$arch.zip" "$zip"

    extracted="$work_dir/extracted"
    mkdir -p "$extracted"
    ditto -x -k "$zip" "$extracted" || die "could not unzip $(basename "$zip")"
    app_src=""
    for candidate in "$extracted"/*.app; do
      [ -d "$candidate" ] || continue
      [ -z "$app_src" ] || die "the zip holds more than one app"
      app_src="$candidate"
    done
    [ -n "$app_src" ] || die "the zip holds no app"

    codesign --verify --deep --strict "$app_src" 2>/dev/null || die "the downloaded app's signature is invalid"
    identifier="$(codesign -dr - "$app_src" 2>&1 | awk '/designated =>/ { for (i = 1; i <= NF; i++) if ($i == "identifier") { gsub(/"/, "", $(i + 1)); print $(i + 1); exit } }')"
    [ "$identifier" = "$EXPECTED_BUNDLE_ID" ] ||
      die "the downloaded app is signed as '$identifier', expected $EXPECTED_BUNDLE_ID"
    team="$(mac_team_id "$app_src")"
    [ "$team" = "$expected_team" ] ||
      die "the downloaded app's Team ID is '$team', expected $expected_team"

    # Stage beside the target so the swap is a rename on one volume.
    staged="$install_dir/.$APP_NAME.installing-$$"
    rm -rf "$staged"
    ditto "$app_src" "$staged" || die "could not copy the app into $install_dir"
    if [ -n "$console_user" ]; then
      chown -R "$console_user" "$staged" || die "could not give $APP_NAME to $console_user"
    fi
    if [ -e "$target" ]; then
      old="$install_dir/.$APP_NAME.old-$$"
      mv "$target" "$old" || die "could not move the existing $APP_NAME aside"
      if ! mv "$staged" "$target"; then
        mv "$old" "$target" || true
        die "could not install $target"
      fi
      rm -rf "$old"
    else
      mv "$staged" "$target" || die "could not install $target"
    fi
    staged=""
    say "installed $target"
  fi

  if [ -n "$running_pid" ]; then
    say "quitting the running TruHub (pid $running_pid)"
    as_console_user osascript -e "tell application id \"$LEGACY_BUNDLE_ID\" to quit" >/dev/null 2>&1 || true
    waited=0
    while kill -0 "$running_pid" 2>/dev/null; do
      [ "$waited" -lt 30 ] || die "TruHub (pid $running_pid) did not quit within 30 s"
      sleep 1
      waited=$((waited + 1))
    done
    legacy_pid="$running_pid"
  fi

  if [ "$launch" -eq 1 ]; then
    set -- --args
    [ -z "$legacy_pid" ] || set -- "$@" "--legacy-pid=$legacy_pid"
    [ -z "$legacy_app" ] || set -- "$@" "--remove-legacy-app=$legacy_app"
    as_console_user open -n -a "$target" "$@" || die "could not launch $target"
    say "launched $target"
  fi
  echo "THEHUB_INSTALLED $target"
}

# ---------------------------------------------------------------- Linux

install_linux() {
  local install_dir target tmp
  [ "$(uname -m)" = "x86_64" ] || die "The Hub ships for x86_64 Linux only"
  if [ -n "${THEHUB_INSTALL_DIR:-}" ]; then
    install_dir="$THEHUB_INSTALL_DIR"
  elif [ -n "$legacy_app" ]; then
    install_dir="$(dirname "$legacy_app")"
  else
    install_dir="$HOME/Applications"
  fi
  mkdir -p "$install_dir" || die "could not create $install_dir"
  target="$install_dir/$APPIMAGE_NAME"
  [ "$target" != "$legacy_app" ] || die "the new AppImage would replace the legacy one at $target"

  # An existing file whose sha512 matches is kept as it is.
  tmp="$install_dir/.$APPIMAGE_NAME.installing-$$"
  if [ -f "$target" ]; then cp -p "$target" "$tmp"; fi
  staged="$tmp"
  download_verified latest-linux.yml "$ASSET_PREFIX-x86_64.AppImage" "$tmp"
  chmod +x "$tmp"
  mv -f "$tmp" "$target" || die "could not install $target"
  staged=""
  say "installed $target"

  if [ "$launch" -eq 1 ]; then
    set --
    [ -z "$legacy_pid" ] || set -- "$@" "--legacy-pid=$legacy_pid"
    [ -z "$legacy_app" ] || set -- "$@" "--remove-legacy-app=$legacy_app"
    # Detached with its output closed, so whoever ran this script sees it exit.
    nohup "$target" "$@" </dev/null >/dev/null 2>&1 &
    say "launched $target"
  fi
  echo "THEHUB_INSTALLED $target"
}

case "$(uname -s)" in
  Darwin) install_mac ;;
  Linux) install_linux ;;
  *) die "unsupported OS: $(uname -s)" ;;
esac
