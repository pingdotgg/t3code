#!/usr/bin/env bash
# Builds the preview Android app (com.t3tools.t3code.preview) from a ref of this fork.
# Linux only: Windows hits MAX_PATH in the React Native build.
# Usage: build.sh [ref]   (default main). The last line is "APK <path>".
set -euo pipefail

REF="${1:-main}"
REPO="${T3_APK_REPO:-https://github.com/gils-studio/t3code.git}"
WORK="${T3_APK_WORK:-$HOME/fleet/work/t3code-apk}"
OUT="${T3_APK_OUT:-$HOME/fleet/work/t3code-apk-out}"
# Signer of the installed app: Expo's prebuild debug keystore. Another signer forces an uninstall, which wipes app data.
EXPECTED_SIGNER=fac61745dc0903786fb9ede62a962b399f7348f0bb6f899b8332667591033b9c

[ -f "$HOME/fleet/tools/env.sh" ] && . "$HOME/fleet/tools/env.sh"
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Android/Sdk}" ANDROID_SDK_ROOT="${ANDROID_HOME:-$HOME/Android/Sdk}"
# Gradle 8 with this React Native version needs JDK 17: the fleet toolbox's (jdk17), else an older hand install.
jdk17=""
for d in "${T3_APK_JAVA_HOME:-}" "$HOME/fleet/tools/jdk17" "$HOME/fleet-tools/jdk-17.0.21+9"; do
  [ -n "$d" ] && [ -x "$d/bin/java" ] && { jdk17=$d; break; }
done
[ -n "$jdk17" ] || { echo "no JDK 17 (set T3_APK_JAVA_HOME or run the fleet toolbox's jdk17 step)" >&2; exit 1; }
export JAVA_HOME="$jdk17"
# The Expo config is TypeScript that only Node 24 loads: the toolbox's node24 or node, whichever is 24.
node_bin=${T3_APK_NODE_BIN:-}
for d in "$HOME/fleet/tools/node24/bin" "$HOME/fleet/tools/node/bin"; do
  [ -z "$node_bin" ] && [ -x "$d/node" ] && [ "$("$d/node" -p 'process.versions.node.split(".")[0]')" = 24 ] && node_bin=$d
done
export PATH="$JAVA_HOME/bin:${node_bin:+$node_bin:}$PATH"
# Fleet jobs run as the fleet user, which has no git login: fetch with the job's GH_TOKEN (--secret GH_TOKEN).
if [ -n "${GH_TOKEN:-}" ]; then
  export GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=credential.helper GIT_CONFIG_VALUE_0='' \
    GIT_CONFIG_KEY_1=credential.helper GIT_CONFIG_VALUE_1='!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f'
fi
export NODE_OPTIONS=--max-old-space-size=4096

# One build per work tree: a second one would check out and prebuild under the first one's Gradle.
mkdir -p "$(dirname "$WORK")"
exec 9>"$WORK.lock"
flock 9 || exit 1

if [ ! -d "$WORK/.git" ]; then
  git clone --filter=blob:none "$REPO" "$WORK"
fi
cd "$WORK"
git fetch --quiet origin "$REF"
git checkout --quiet --force --detach FETCH_HEAD
# A build that lacks commits of main would roll the phones back: a build queued at 14:04 with main's sha of
# then waited for the lock behind a crash fix, built after it and put the crashing app back on both phones
# (t3code#254). So the ref must contain the current main; T3_APK_ALLOW_BEHIND_MAIN=1 builds it anyway.
git fetch --quiet origin main
behind=$(git rev-list --count HEAD..FETCH_HEAD)
if [ "$behind" != 0 ] && [ "${T3_APK_ALLOW_BEHIND_MAIN:-}" != 1 ]; then
  echo "refusing: $REF lacks $behind commit(s) of main; installing it would undo them on the phones." >&2
  echo "Merge main into the branch, or build main. T3_APK_ALLOW_BEHIND_MAIN=1 overrides." >&2
  git log --oneline HEAD..FETCH_HEAD | head -n 10 >&2
  exit 3
fi
git clean -fdxq -e node_modules
COMMIT=$(git rev-parse --short HEAD)
git log -1 --format='BUILD %h %cI %s'
node -v

[ -f .env ] || cp .env.example .env
PNPM_PREFIX="$HOME/fleet/tools/pnpm12"
# pnpm's install script swaps its sh fallback for the native binary; the fleet user's npm skips
# scripts (fleet#161), and the fallback is on every job's PATH, where vp cannot run it (#184).
if [ "$(head -c 4 "$PNPM_PREFIX/lib/node_modules/pnpm/pnpm" 2>/dev/null)" != $'\x7fELF' ]; then
  rm -rf "$PNPM_PREFIX"
  npm i -g --ignore-scripts=false --allow-scripts=pnpm --prefix "$PNPM_PREFIX" pnpm@12.14.0
fi
export PATH="$PNPM_PREFIX/bin:$PATH"
pnpm install --frozen-lockfile --config.engine-strict=false

cd apps/mobile
APP_VARIANT=preview EXPO_NO_GIT_STATUS=1 npx expo prebuild --clean --platform android --no-install
cd android
# A rising versionCode, so the phones never take an older build over a newer one: fleet skips a build
# with a lower versionCode than the installed one (t3code#254, home ADR 0011). Expo's default is 1 for
# every build; the commit count only rises along main (the same number the host builds carry).
VERSION_CODE=$(git rev-list --count HEAD)
sed -i -E "s/^([[:space:]]*versionCode )[0-9]+/\1$VERSION_CODE/" app/build.gradle
grep -qE "^[[:space:]]*versionCode $VERSION_CODE\b" app/build.gradle || { echo "could not set versionCode $VERSION_CODE in app/build.gradle" >&2; exit 1; }
echo "versionCode $VERSION_CODE"
# R8 (minifyReleaseWithR8) runs out of a 2.5 GB heap (t3code#188, #260); 4 GB and 6 GB both build.
# Take 6 GB where at least 10 GB are free, else 4 GB; T3_APK_GRADLE_HEAP (e.g. 3072m) overrides.
avail_mb=$(awk '/MemAvailable/ {print int($2 / 1024)}' /proc/meminfo 2>/dev/null || echo 0)
heap=${T3_APK_GRADLE_HEAP:-$([ "${avail_mb:-0}" -ge 10240 ] && echo 6144m || echo 4096m)}
echo "gradle heap $heap (free ${avail_mb} MB)"
APP_VARIANT=preview ./gradlew assembleRelease \
  -PreactNativeArchitectures=arm64-v8a \
  --no-daemon --console=plain --max-workers=2 \
  "-Dorg.gradle.jvmargs=-Xmx$heap" \
  -Dkotlin.compiler.execution.strategy=in-process

APK=$(ls app/build/outputs/apk/release/*.apk | head -n 1)
APKSIGNER=$(ls -d "$ANDROID_HOME"/build-tools/*/apksigner | sort -V | tail -n 1)
SIGNER=$("$APKSIGNER" verify --print-certs "$APK" | sed -n 's/.*SHA-256 digest: //p' | head -n 1)
if [ "$SIGNER" != "$EXPECTED_SIGNER" ]; then
  echo "Signer $SIGNER is not the installed app's signer; refusing to ship this APK." >&2
  exit 1
fi

mkdir -p "$OUT"
DEST="$OUT/t3-preview-$COMMIT.apk"
cp "$APK" "$DEST"
echo "APK $DEST"
