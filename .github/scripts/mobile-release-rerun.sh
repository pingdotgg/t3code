#!/usr/bin/env bash
# Stop if another commit already cut the release branch for this build tag's version.
# Rerunning failed build jobs skips the branch check in mobile-eas-production.yml, which
# would submit a store build that gets no OTAs.
set -euo pipefail

version="$(basename "$(dirname "$1")")"
branch="release/mobile-$version"
if [ "$GITHUB_REF_NAME" = "$branch" ]; then exit 0; fi
refs="$(git ls-remote origin "refs/heads/$branch" "refs/tags/mobile-*-release/$version/*")"
if grep -qF "refs/heads/$branch" <<<"$refs" && ! grep -q "^$(git rev-parse HEAD)" <<<"$refs"; then
  echo "::error::$branch was cut from another commit. Build from $branch, or build a new version."
  exit 1
fi
