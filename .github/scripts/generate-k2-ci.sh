#!/bin/sh
# Writes k2-ci.yml: ci.yml on GitHub-hosted runners, since this fork has no Blacksmith runners.
# Hosted runners have half the cores of upstream's, so every timeout doubles.
set -eu
cd "$(dirname "$0")/../workflows"
{
  echo "# Generated from ci.yml by .github/scripts/generate-k2-ci.sh. Do not edit; rerun it after each upstream sync."
  perl -pe '
    s/^name: CI$/name: K2 CI/;
    s/group: ci-/group: k2-ci-/;
    s/blacksmith-\d+vcpu-ubuntu-2404/ubuntu-24.04/;
    s/blacksmith-\d+vcpu-macos-\d+/macos-latest/;
    s/timeout-minutes: (\d+)/"timeout-minutes: " . $1 * 2/e;
  ' ci.yml
} > k2-ci.yml
