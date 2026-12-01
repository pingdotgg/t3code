#!/usr/bin/env bash
# Derives .github/workflows/ominax-ci.yml from upstream's ci.yml for the
# t3-learn fork. Upstream runs CI on Blacksmith runners, which the fork has no
# account for, so their jobs would queue forever. Editing ci.yml itself would
# conflict with every upstream sync, so the fork keeps ci.yml untouched (and
# disabled) and runs this generated copy on GitHub-hosted runners instead.
#
# Rerun after every upstream sync and commit the result if it changed:
#   bash .github/scripts/ominax-ci.sh
# Lint fails while the committed copy differs from this script's output.
#
# Linux CI runs in the isolated OminaX KVM pool; the fork never runs on GitHub's hosted Macs (med, REL-71), so the macOS-only
# Mobile Native Static Analysis job is always skipped and Check accepts that.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source_file="$root/.github/workflows/ci.yml"
output_file="$root/.github/workflows/ominax-ci.yml"

# Blacksmith macOS runners are Apple silicon; GitHub's macos-26 is arm64 too (the job is off here).
# Lint always runs and Check already needs it, so the drift guard lives there.
# Test Web runs on two 8 vCPU runners upstream. Browser test files share one
# Chromium page, and on a slower 4 vCPU runner the heaviest file previews then
# miss their 15s test and waitFor windows, so the fork splits Test Web across
# four runners. Upstream's PDF reload test still takes 13-15s there, so tests
# get 30s. vp run passes a `--` through, so the flags follow the script.
# A newer run on a PR cancels the older one. On main a running run finishes and
# releases (REL-82); GitHub keeps only the newest pending run behind it.
transform='
s/^name: CI$/name: OminaX CI/
s/^  group: ci-\$\{\{ github\.event\.pull_request\.number \|\| github\.sha \}\}$/  group: ominax-ci-${{ github.ref }}/
s/^  cancel-in-progress: \$\{\{ github\.event_name == '\''pull_request'\'' \}\}$/  cancel-in-progress: ${{ github.ref != '\''refs\/heads\/main'\'' }}/
s/^( *)runs-on: blacksmith-[0-9]+vcpu-ubuntu-2404$/\1runs-on: ominax-linux-x64/
s/^( *)runs-on: ubuntu-24.04$/\1runs-on: ominax-linux-x64/
s/^( *)runs-on: blacksmith-[0-9]+vcpu-macos-[0-9]+$/\1runs-on: macos-26/
/^  mobile_native_static_analysis:$/,/^  [a-z_]+:$/s/^    if: .*$/    if: false/
s/mobile_native_static_analysis: \["mobile_native"\]/mobile_native_static_analysis: []/
# Test and Test Web shards take 6-10 min on the KVM VMs, so their 10 min limit cancelled green runs
# under memory pressure (REL-94); they get the 20 min Test Server has.
/^  test:$/,/^  [a-z_]+:$/s/^    timeout-minutes: 10$/    timeout-minutes: 20/
/^  test_web:$/,/^  [a-z_]+:$/{
  s/^    timeout-minutes: 10$/    timeout-minutes: 20/
  s/^(        shard: )\[1, 2\]$/\1[1, 2, 3, 4]/
  s/^(        run: vp run --filter @t3tools\/web test --shard .+\}\})$/\1 --testTimeout=30000/
}
# The scripted learner (scripts/learner-e2e.ts) drives the web build this job
# just made against a source server on Replay, so a server-only PR runs it too
# and needs the Chromium the boot check installs.
/^  build:$/,/^  [a-z_]+:$/{
  s/^    timeout-minutes: 10$/    timeout-minutes: 15/
  /^      - name: Resolve Playwright version$/,/^      - name: Boot the built web client$/{
    s/needs\.changes\.outputs\.test_web != '\''false'\''/(& || needs.changes.outputs.test_server != '\''false'\'')/
  }
  /^        run: node apps\/web\/scripts\/verify-built-boot\.ts$/a\
\
      - name: Run the scripted learner\
        if: ${{ !cancelled() && steps.build.outcome == '\''success'\'' && (needs.changes.outputs.test_web != '\''false'\'' || needs.changes.outputs.test_server != '\''false'\'') }}\
        timeout-minutes: 8\
        run: node scripts/learner-e2e.ts --skip-build --out "$RUNNER_TEMP/learner-e2e"\
\
      - name: Upload scripted learner results\
        if: failure()\
        uses: actions/upload-artifact@v7\
        with:\
          name: learner-e2e\
          path: ${{ runner.temp }}/learner-e2e
}
# REL-81: a PR merged while up to date leaves main with the exact tree its PR
# run tested. PR runs name an artifact after their tree; a push to main whose
# tree has a passing PR run reuses it and skips every other job, Lint included.
# The sync dispatch asks for the same with reuse=true (REL-82). Plain
# dispatches and any other tree run in full, so a green main run still means
# this exact tree passed CI.
/^  changes:$/,/^  [a-z_]+:$/{
  s/^    runs-on: /    permissions:\
      contents: read\
      actions: read\
&/
  s/^    outputs:$/&\
      lint: ${{ steps.tested.outputs.lint }}/
  s/^(      [a-z_]+: \$\{\{ steps\.detect\.outputs\.([a-z_]+)) \}\}$/\1 || steps.tested.outputs.\2 }}/
  /^      - name: Detect affected jobs$/i\
      - name: Record the tested tree\
        id: tree\
        run: echo "tree=$(git rev-parse '\''HEAD^{tree}'\'' | tee "$RUNNER_TEMP/tree")" >> "$GITHUB_OUTPUT"\
\
      - name: Upload the tested tree\
        if: github.event_name == '\''pull_request'\''\
        uses: actions/upload-artifact@v7\
        with:\
          name: ominax-tested-tree-${{ steps.tree.outputs.tree }}\
          path: ${{ runner.temp }}/tree\
          retention-days: 30\
          overwrite: true\
\
      - name: Reuse a passing PR run of this tree\
        id: tested\
        if: github.event_name == '\''push'\'' || inputs.reuse\
        env:\
          GH_TOKEN: ${{ github.token }}\
          TREE: ${{ steps.tree.outputs.tree }}\
        run: |\
          for id in $(gh api "repos/$GITHUB_REPOSITORY/actions/artifacts?name=ominax-tested-tree-$TREE" -q '\''.artifacts[].workflow_run.id'\'' | sort -u); do\
            url="$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$id" -q '\''select(.path == ".github/workflows/ominax-ci.yml" and .event == "pull_request" and .head_repository.full_name == .repository.full_name and .conclusion == "success") | .html_url'\'' || true)"\
            if [ -n "$url" ]; then\
              echo "$url passed this exact tree; skipping every job."\
              { echo "run=$url"; echo lint=false; node .github/scripts/ci-changes.cjs --paths /dev/null; } >> "$GITHUB_OUTPUT"\
              exit 0\
            fi\
          done\
          echo "No passing PR run tested tree $TREE; running every job."\

  /^        id: detect$/a\
        if: steps.tested.outputs.run == '\'''\''
}
# Test Server detects its own gate, so it needs the reuse result too.
s/^    name: Test Server \$\{\{ matrix\.shard \}\}$/&\
    needs: changes\
    if: ${{ !cancelled() \&\& needs.changes.outputs.test_server != '\''false'\'' }}/
/^  lint:$/,/^  [a-z_]+:$/s/^    name: Lint$/&\
    needs: changes\
    if: ${{ !cancelled() \&\& needs.changes.outputs.lint != '\''false'\'' }}/
/^      - name: Reject repository-owned PR assets$/i\
      - name: Require ominax-ci.yml to match ci.yml\
        run: bash .github/scripts/ominax-ci.sh && git diff --exit-code -- .github/workflows/ominax-ci.yml\

'
# workflow_dispatch runs every job on demand (ci-changes has no base commit to
# diff against and fails open) unless reuse=true finds a passing PR run of the
# tree. A second copy of the key would invalidate the workflow, so add it only
# while upstream has none.
if ! grep -q '^  workflow_dispatch:' "$source_file"; then
  transform+='
s/^on:$/on:\
  workflow_dispatch:\
    inputs:\
      reuse:\
        description: Skip every job if a passing PR run tested this exact tree\
        type: boolean\
        default: false/
'
fi

generated="$(
  printf '%s\n' \
    "# Generated by .github/scripts/ominax-ci.sh from .github/workflows/ci.yml." \
    "# Do not edit by hand. Regenerate with: bash .github/scripts/ominax-ci.sh" \
    ""
  sed -E "$transform" "$source_file"
)"

# Fail loudly when upstream changes a line the transform depends on, rather
# than writing a workflow that queues on Blacksmith or shadows upstream's name.
fail() {
  echo "ominax-ci.sh: $*; update the transform for the new ci.yml." >&2
  exit 1
}
count() { grep -c "$1" <<<"$generated" || true; }
[[ $(count '^name: OminaX CI$') -eq 1 ]] || fail "workflow name not rewritten"
[[ $(count '^  group: ominax-ci-\${{ github.ref }}$') -eq 1 &&
  $(count "^  cancel-in-progress: \${{ github.ref != 'refs/heads/main' }}$") -eq 1 ]] ||
  fail "concurrency not rewritten"
[[ $(count '^  workflow_dispatch:') -eq 1 && $(count '^      reuse:$') -eq 1 ]] ||
  fail "expected exactly one workflow_dispatch trigger, with a reuse input"
[[ $(count '^    name: Check$') -eq 1 ]] || fail "aggregate Check job missing"
[[ $(count '^      - name: Require ominax-ci.yml to match ci.yml$') -eq 1 ]] ||
  fail "drift guard not inserted into Lint"
[[ $(count '^    name: Test Web \${{ matrix.shard }}$') -eq 1 ]] ||
  fail "Test Web shards not applied"
[[ $(count '^        shard: \[1, 2, 3, 4\]$') -eq 1 ]] || fail "Test Web shards not widened to four"
[[ $(count '^        run: vp run --filter @t3tools/web test --shard .* --testTimeout=30000$') -eq 1 ]] ||
  fail "Test Web timeout flag not applied"
[[ $(count '^    timeout-minutes: 20$') -eq 3 ]] || fail "Test and Test Web job timeouts not raised to 20"
[[ $(count '^      - name: Run the scripted learner$') -eq 1 ]] ||
  fail "scripted learner step not appended to Build"
[[ $(count "test_web != 'false' || needs.changes.outputs.test_server != 'false'") -eq 5 ]] ||
  fail "Chromium steps not widened for server-only changes"
[[ $(count '^    if: false$') -eq 1 && $(count 'mobile_native_static_analysis: \[\]') -eq 1 ]] ||
  fail "macOS job not disabled"
[[ $(count '|| steps.tested.outputs.') -eq 10 && $(count '^      - name: Reuse a passing PR run of this tree$') -eq 1 &&
  $(count "^        if: steps.tested.outputs.run == ''$") -eq 1 && $(count "needs.changes.outputs.lint != 'false'") -eq 1 &&
  $(count "needs.changes.outputs.test_server != 'false' }}$") -eq 1 ]] ||
  fail "tested-tree reuse not applied"
# Any runner label, including one set through a matrix or an input.
if grep -nE 'blacksmith-[0-9]+vcpu-' <<<"$generated" >&2; then
  fail "unmapped Blacksmith runner"
fi

printf '%s\n' "$generated" > "$output_file"
