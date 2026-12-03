#!/usr/bin/env bash
# rocc telemetry guard: fails (exit 1) if a phone-home endpoint or the expo-observe package
# reappears after a rebase onto upstream, if the analytics stub marker is gone, if a third-party
# analytics SDK becomes a dependency, if telemetry code starts reading provider sign-in files, or if
# an upstream brand string survives the generated rebrand (`node scripts/rocc-rebrand.ts --check`), if
# a URL host in shipped client code is not in scripts/rocc-client-hosts.txt, or if the mobile Expo
# config defaults to OTA updates, a relay, OTLP, a Clerk key or an EAS project (rocc-client-check.mjs).
#
#   bash scripts/rocc-telemetry-guard.sh                      static checks (CI and fork-rebase.sh run these)
#   bash scripts/rocc-telemetry-guard.sh --runtime            also the idle-launch egress check of the server
#                                                             (scripts/rocc-egress-check.mjs; needs a built dist
#                                                             and Node 26 on PATH; extra args are passed through)
#   bash scripts/rocc-telemetry-guard.sh --runtime --desktop  the same for the unpackaged desktop app
#                                                             (build first: pnpm run build:desktop)
set -u

runtime=0
if [ "${1:-}" = "--runtime" ]; then
  runtime=1
  shift
fi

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

# Third-party analytics and error-reporting SDKs, as dependencies in any package.json or the lockfile.
SDK_PATTERN='["'"'"'/ ](@sentry/|posthog|@segment/|mixpanel|@amplitude/|@datadog/|statsig|@vercel/analytics|@axiomhq/|expo-insights)'
# @vercel/analytics reaches the lockfile only as a transitive dependency of the Astro Vercel adapter
# that the docs/marketing sites build with; none of the shipped apps (server, web, desktop, mobile)
# depend on it. A direct dependency still shows up in a package.json hit.
hits=$(git grep -nIE -e "$SDK_PATTERN" -- '*package.json' pnpm-lock.yaml ":(exclude).repos" |
  grep -vE '^pnpm-lock\.yaml:[0-9]+:.*@vercel/analytics' || true)
if [ -n "$hits" ]; then
  echo "rocc-telemetry-guard: analytics SDK dependency found:"
  echo "$hits" | sed 's/^/  /'
  fail=1
fi

# Upstream's analytics once identified users by reading Codex and Claude sign-in files and hashing
# the account IDs. Telemetry code must not touch provider credential files again.
CREDS_PATTERN='\.codex|\.claude|auth\.json|credentials'
hits=$(git grep -nIE -e "$CREDS_PATTERN" -- 'apps/*/src/telemetry/*' 'packages/*/src/*telemetry*' ':!*.test.ts' || true)
if [ -n "$hits" ]; then
  echo "rocc-telemetry-guard: telemetry code references provider credential files:"
  echo "$hits" | sed 's/^/  /'
  fail=1
fi

# The generated rebrand must leave no upstream brand string behind in the targeted user-visible
# surfaces (see scripts/rocc-rebrand.json): a silent upstream addition fails here. Needs Node 26.
if [ -f scripts/rocc-rebrand.ts ]; then
  if ! node scripts/rocc-rebrand.ts --check; then
    fail=1
  fi
fi

# Client host allowlist and mobile config defaults. Needs Node 26 (imports apps/mobile/app.config.ts).
if ! node scripts/rocc-client-check.mjs; then
  fail=1
fi

if [ "$fail" -ne 0 ]; then
  exit 1
fi
echo "rocc-telemetry-guard: ok"

if [ "$runtime" -eq 1 ]; then
  node scripts/rocc-egress-check.mjs "$@" || exit $?
fi
