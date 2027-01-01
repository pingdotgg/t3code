#!/usr/bin/env bash
# Build a standalone CabriCode Android Release APK inside Docker (zero Android SDK on host).
#
# Usage:
#   T3CODE_RELAY_URL=https://cloud.example.com \
#   T3CODE_HOSTED_APP_URL=https://cloud.example.com \
#   bash deploy/homelab/build-android-apk.sh
#
# Optional env vars:
#   APP_VARIANT=production|preview|development   (default: production)
#   ANDROID_ABI=arm64-v8a                        (default: arm64-v8a; comma-separated for multi-ABI)
#   OUT_DIR=./release                            (default: <repo>/release)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
APP_VARIANT="${APP_VARIANT:-production}"
ANDROID_ABI="${ANDROID_ABI:-arm64-v8a}"
OUT_DIR="${OUT_DIR:-${REPO_ROOT}/release}"
IMAGE_NAME="cabricode-android-builder:local"

if [[ -z "${T3CODE_RELAY_URL:-}" ]]; then
  echo "Warning: T3CODE_RELAY_URL is unset — CabriCode Cloud sign-in will be disabled in this APK." >&2
  echo "         (Direct LAN / Tailscale pairing will still work.)" >&2
fi

mkdir -p "${OUT_DIR}"

echo "[1/3] Building Android toolchain Docker image (${IMAGE_NAME})..."
docker build -f "${REPO_ROOT}/deploy/homelab/Dockerfile.android" -t "${IMAGE_NAME}" "${REPO_ROOT}/deploy/homelab"

echo "[2/3] Running Expo prebuild + Gradle :app:assembleRelease (${APP_VARIANT}, ${ANDROID_ABI})..."
docker run --rm \
  -v "${REPO_ROOT}:/src:ro" \
  -v "${OUT_DIR}:/out" \
  -v cabricode_android_gradle:/root/.gradle \
  -v cabricode_android_sdk:/opt/android-sdk-cache \
  -v cabricode_android_pnpm:/root/.local/share/pnpm/store \
  -v cabricode_android_ccache:/root/.ccache \
  -e APP_VARIANT="${APP_VARIANT}" \
  -e ANDROID_ABI="${ANDROID_ABI}" \
  -e T3CODE_RELAY_URL="${T3CODE_RELAY_URL:-}" \
  -e T3CODE_HOSTED_APP_URL="${T3CODE_HOSTED_APP_URL:-${T3CODE_RELAY_URL:-}}" \
  -e NODE_OPTIONS="--max-old-space-size=6144" \
  -e CMAKE_C_COMPILER_LAUNCHER=ccache \
  -e CMAKE_CXX_COMPILER_LAUNCHER=ccache \
  -e CCACHE_DIR=/root/.ccache \
  -e CCACHE_MAXSIZE=5G \
  -e EXPO_NO_TELEMETRY=1 \
  -e CI=1 \
  "${IMAGE_NAME}" \
  bash -euo pipefail -c '
    # Seed persistent SDK cache volume on first run so NDK/platforms survive rebuilds
    if [[ ! -d /opt/android-sdk-cache/cmdline-tools ]]; then
      cp -a /opt/android-sdk/. /opt/android-sdk-cache/
    fi
    export ANDROID_HOME=/opt/android-sdk-cache
    export ANDROID_SDK_ROOT=/opt/android-sdk-cache
    export PATH="${ANDROID_HOME}/cmdline-tools/latest/bin:${ANDROID_HOME}/platform-tools:${PATH}"

    # Copy repo into writable container workspace (keeps host checkout clean)
    mkdir -p /workspace
    tar -C /src \
      --exclude="./node_modules" \
      --exclude="./apps/*/node_modules" \
      --exclude="./packages/*/node_modules" \
      --exclude="./apps/mobile/android" \
      --exclude="./.git" \
      --exclude="./release" \
      -cf - . | tar -C /workspace -xf -

    cd /workspace
    pnpm install --frozen-lockfile --filter=@t3tools/mobile...

    cd /workspace/apps/mobile
    EXPO_NO_GIT_STATUS=1 pnpm exec expo prebuild --clean --platform android --no-install

    # genai-speech-recognition-1.0.0-alpha2 ships Kotlin 2.4 metadata while Expo SDK 58 uses Kotlin 2.2
    cat >/tmp/kotlin-compat.init.gradle <<'\''GRADLE'\''
allprojects {
  tasks.matching { it.class.name.contains("KotlinCompile") }.configureEach {
    compilerOptions.freeCompilerArgs.add("-Xskip-metadata-version-check")
  }
}
GRADLE

    cd /workspace/apps/mobile/android
    chmod +x ./gradlew
    ./gradlew :app:assembleRelease \
      --init-script /tmp/kotlin-compat.init.gradle \
      -PreactNativeArchitectures="${ANDROID_ABI}" \
      -Dorg.gradle.caching=true \
      -x lintVitalAnalyzeRelease \
      -x lintVitalRelease \
      --no-daemon

    APK_SRC="app/build/outputs/apk/release/app-release.apk"
    APK_OUT="/out/cabricode-${APP_VARIANT}-${ANDROID_ABI//,/-}.apk"
    cp "${APK_SRC}" "${APK_OUT}"
    ls -lh "${APK_OUT}"
  '

echo "[3/3] Done! APK written to: ${OUT_DIR}/cabricode-${APP_VARIANT}-${ANDROID_ABI//,/-}.apk"
