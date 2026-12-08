#!/usr/bin/env bash
# Reads conflicted paths, one per line, and prints those the resolver must not get: conflicts git
# could not mark (binary, delete, rename), and any conflict under .github/ or scripts/fork/, which
# the resolver may not edit because jobs holding the fork's secrets run them.
set -euo pipefail

while IFS= read -r path || [ -n "$path" ]; do
  [ -n "$path" ] || continue
  case "$path" in
    .github/* | scripts/fork/*) echo "$path" ;;
    *) grep -qE '^<<<<<<< ' -- "$path" 2>/dev/null || echo "$path" ;;
  esac
done
