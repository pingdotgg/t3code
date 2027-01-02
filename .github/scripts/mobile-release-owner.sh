#!/usr/bin/env bash
# Prints the newest release branch version for <ios|android> <fingerprint>, or nothing.
# Versions with the same fingerprint share updates, so only the newest branch publishes
# and two branches never overwrite each other.
set -euo pipefail

prefix="refs/tags/mobile-$1-release"
# Assigned before the loop so a failed lookup exits under pipefail instead of reading as no owner.
refs="$(git ls-remote origin 'refs/heads/release/mobile-*' "$prefix/*/$2" | cut -f2)"
sed -n "s|^$prefix/\(.*\)/$2\$|\1|p" <<<"$refs" | while read -r version; do
  if grep -qxF "refs/heads/release/mobile-$version" <<<"$refs"; then echo "$version"; fi
done | sort -V | tail -1
