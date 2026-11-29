#!/usr/bin/env bash
# Orbit task baseline and handoff check for Conn (Project 86).
# Runs the native Rust checks for both the shared client-core workspace (crates/)
# and Conn Server (apps/conn-server). Keeps checks fast enough for task handoffs
# while catching formatting, lint, and test regressions on Linux containers.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"
export PATH="$HOME/.cargo/bin:$PATH"

echo "==> Checking shared Rust core (crates/*)"
cargo fmt --all --manifest-path Cargo.toml --check
cargo clippy --locked --manifest-path Cargo.toml --workspace --all-targets -- -D warnings
cargo test --locked --manifest-path Cargo.toml --workspace --no-fail-fast

echo "==> Checking Conn Server (apps/conn-server)"
env -u CONN_SERVER_BROWSER_PATH bash apps/conn-server/tools/check.sh --group rust

# Write Orbit's handoff delivery receipt when running in a git checkout.
if git_dir="$(git rev-parse --absolute-git-dir 2>/dev/null)"; then
  head_sha="$(git rev-parse HEAD)"
  tree_sha="$(git rev-parse 'HEAD^{tree}')"
  mkdir -p "$git_dir/orbit-handoff"
  printf '{"commit":"%s","tree":"%s","parts":[{"name":"orbit-task-check","result":"passed","seconds":1.0}]}\n' \
    "$head_sha" "$tree_sha" > "$git_dir/orbit-handoff/delivery.json"
fi
