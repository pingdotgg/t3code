#!/usr/bin/env bash
# Print the path to a fresh upstream checkout. Install its dependencies only for replay.
set -euo pipefail

rev=checkpoint
install=false
while (($#)); do
  case "$1" in
    --rev) rev="${2:?--rev requires checkpoint, tip or a full commit SHA}"; shift 2 ;;
    --install) install=true; shift ;;
    *) echo "usage: tools/t3-checkout.sh [--rev checkpoint|tip|<sha>] [--install]" >&2; exit 2 ;;
  esac
done

here="$(cd "$(dirname "$0")" && pwd)"
url=https://github.com/pingdotgg/t3code.git
case "$rev" in
  checkpoint)
    sha="$(sed -n '/<!-- provider-audit-checkpoint:start -->/,/<!-- provider-audit-checkpoint:end -->/s/.*Upstream reviewed through:\*\* `\([0-9a-f]\{40\}\)`.*/\1/p' "$here/../docs/upkeep.md")"
    ;;
  tip) sha=tip ;;
  *) sha="$rev" ;;
esac
[[ "$sha" = tip || "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "Expected a full upstream commit SHA, got '$sha'." >&2; exit 2; }

checkout="$(mktemp -d "${TMPDIR:-/tmp}/conn-t3-audit.XXXXXX")"
trap 'rm -rf "$checkout"' EXIT
git -C "$checkout" init -q
git -C "$checkout" remote add origin "$url"
git -C "$checkout" fetch --quiet --filter=blob:none --no-tags origin refs/heads/main:refs/remotes/origin/main
if [[ "$sha" = tip ]]; then
  sha="$(git -C "$checkout" rev-parse refs/remotes/origin/main)"
fi
git -C "$checkout" merge-base --is-ancestor "$sha" refs/remotes/origin/main || {
  echo "Commit $sha is outside upstream main history." >&2
  exit 2
}
git -C "$checkout" checkout --quiet --detach "$sha"
if "$install"; then
  (cd "$checkout" && CI=1 vp i --frozen-lockfile) >&2
fi
echo "Upstream T3 $sha" >&2
printf '%s\n' "$checkout"
trap - EXIT
