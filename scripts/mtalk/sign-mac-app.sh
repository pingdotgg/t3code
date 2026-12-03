#!/usr/bin/env bash
# Signs a built macOS mTalk.app bundle with a stable local Keychain certificate
# (Developer ID Application or Apple Development) AFTER mtalk-build-info.json is stamped.
# A stable signing identity lets macOS Keychain ("mtalk Safe Storage") and TCC permissions
# persist across 1-click in-app updates instead of re-prompting on every rebuild.
set -euo pipefail

APP_PATH="${1:-}"
if [ -z "$APP_PATH" ] || [ ! -d "$APP_PATH" ]; then
  echo "Usage: $0 <path-to-mTalk.app>" >&2
  exit 1
fi

if [ "${MTALK_SKIP_MAC_SIGN:-0}" = "1" ]; then
  echo "==> Skipping macOS code signing (MTALK_SKIP_MAC_SIGN=1)."
  exit 0
fi

resolve_identity() {
  if [ -n "${MTALK_MAC_SIGN_IDENTITY:-}" ]; then
    printf '%s' "$MTALK_MAC_SIGN_IDENTITY"
    return 0
  fi

  local identities
  identities="$(security find-identity -v -p codesigning 2>/dev/null || true)"

  local match
  match="$(printf '%s\n' "$identities" | grep 'Developer ID Application:' | head -n 1 | awk '{print $2}' || true)"
  if [ -n "$match" ]; then
    printf '%s' "$match"
    return 0
  fi

  match="$(printf '%s\n' "$identities" | grep 'Apple Development:' | head -n 1 | awk '{print $2}' || true)"
  if [ -n "$match" ]; then
    printf '%s' "$match"
    return 0
  fi

  return 1
}

SIGN_IDENTITY="$(resolve_identity || true)"
if [ -z "$SIGN_IDENTITY" ]; then
  echo "==> No local macOS signing certificate found in Keychain; keeping ad-hoc signature."
  exit 0
fi

SIGN_LABEL="$(security find-identity -v -p codesigning 2>/dev/null | grep "$SIGN_IDENTITY" | head -n 1 | sed -E 's/.*"([^"]+)".*/\1/' || printf '%s' "$SIGN_IDENTITY")"
echo "==> Signing $APP_PATH with '$SIGN_LABEL'..."
codesign --force --deep --sign "$SIGN_IDENTITY" "$APP_PATH"
codesign --verify --deep --strict "$APP_PATH"
echo "==> Verified macOS code signature."
