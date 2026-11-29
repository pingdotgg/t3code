#!/usr/bin/env bash
# rocc telemetry guard: fails (exit 1) if a phone-home endpoint or the expo-observe package
# reappears after a rebase onto upstream, or if the analytics stub marker is gone.
set -u

cd "$(git rev-parse --show-toplevel)"

STUB_FILE="apps/server/src/telemetry/AnalyticsService.ts"
MARKER="ROCC_TELEMETRY_STUB"
fail=0

# Patterns (extended regex):
#  - T3 product analytics ingest host
#  - Axiom ingest endpoints (api.axiom.co / *.axiom.co / *.axiom.com ingest hosts)
#  - the expo-observe package as a quoted module/dependency name or a lockfile key
PATTERNS=(
  'ingest\.t3\.codes'
  '[A-Za-z0-9.-]*axiom\.(co|com)/(v1|api)'
  'api\.axiom\.(co|com)'
  'ingest\.axiom\.(co|com)'
  '["'"'"']expo-observe["'"'"']'
  'expo-observe@'
)

# Exclusions, each justified:
#  - the stub file: it keeps the upstream implementation (and its default ingest host) as an
#    unused `liveLayer`, so ingest.t3.codes legitimately remains there.
#  - lockfiles are deliberately NOT excluded: pnpm-lock.yaml is where a revived expo-observe
#    dependency shows up (`expo-observe@x.y.z`), and it produces no false positives on the others.
#  - docs/: upstream documentation describes T3's telemetry and expo-observe by name; it is prose,
#    not wiring, and rewriting it would conflict on every rebase.
#  - this script and the workflow: they necessarily contain the patterns.
#  - .repos/: vendored third-party checkouts, not our code.
EXCLUDES=(
  ":(exclude)$STUB_FILE"
  ":(exclude)docs"
  ":(exclude)scripts/rocc-telemetry-guard.sh"
  ":(exclude).github/workflows/rocc-guard.yml"
  ":(exclude).repos"
)

for pattern in "${PATTERNS[@]}"; do
  hits=$(git grep -nIE -e "$pattern" -- . "${EXCLUDES[@]}" || true)
  if [ -n "$hits" ]; then
    echo "rocc-telemetry-guard: forbidden pattern /$pattern/ found:"
    echo "$hits" | sed 's/^/  /'
    fail=1
  fi
done

if ! git grep -qF -e "$MARKER" -- "$STUB_FILE"; then
  echo "rocc-telemetry-guard: marker $MARKER missing from $STUB_FILE (analytics stub lost in a rebase?)"
  fail=1
fi

if [ "$fail" -ne 0 ]; then
  exit 1
fi
echo "rocc-telemetry-guard: ok"
