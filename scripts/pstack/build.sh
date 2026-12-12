#!/usr/bin/env bash
# Builds the pstack this fork's cloud environments get: chhoumann/t3-pstack, a T3 port of
# cursor/plugins pstack, with this fork's model tiers, flattened from its Claude Code and Codex
# plugin into plain skill directories. Claude and Codex read the same tree. Needs node and bun.
#
# usage: build.sh <t3-pstack clone> <revision> <out>
# Writes <out>/skills, then prints "<version> <commit>".
# Exits non-zero without writing <out> when a skill names a plugin file the build drops.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
clone="$1"
commit="$(git -C "$clone" rev-parse --verify "$2^{commit}")"
out="$3"

scratch="$(mktemp -d)"
cleanup() {
  git -C "$clone" worktree remove --force "$scratch/tree" >/dev/null 2>&1 || true
  rm -rf "$scratch"
}
trap cleanup EXIT
git -C "$clone" worktree add -q --detach "$scratch/tree" "$commit"
tree="$scratch/tree"

# This fork's model tiers (models.json beside this script) replace t3-pstack's, and its own
# generator restamps every skill's Models section from them.
node -e 'const fs = require("fs"); const [policy, tiers] = process.argv.slice(1);
  const p = JSON.parse(fs.readFileSync(policy, "utf8")); p.tiers = JSON.parse(fs.readFileSync(tiers, "utf8"));
  fs.writeFileSync(policy, JSON.stringify(p, null, 2) + "\n");' "$tree/plugins/pstack/models.json" "$here/models.json"
(cd "$tree" && bun install --frozen-lockfile --silent && bun tools/generate.mjs) >&2
cp -R "$tree/plugins/pstack" "$scratch/pstack"
skills="$scratch/pstack/skills"

# The skills read agent briefs at `<plugin root>/agents/`, beside `skills/`. A box receives
# only skill directories, so the briefs move into poteto-mode and the references follow.
mv "$scratch/pstack/agents" "$skills/poteto-mode/agents"
find "$skills" -name '*.md' -exec perl -pi -e 's|<plugin root>/agents/|<plugin root>/skills/poteto-mode/agents/|g' {} +
mv "$scratch/pstack/models.json" "$skills/setup-pstack/models.json"
perl -pi -e 's|"\.\./\.\./\.\./models\.json"|"../models.json"|' "$skills/setup-pstack/scripts/t3-sheet.mjs"
if ! grep -q '"\.\./models\.json"' "$skills/setup-pstack/scripts/t3-sheet.mjs"; then
  echo "t3-sheet.mjs at t3-pstack $commit no longer reads ../../../models.json; update build.sh to its new path." >&2
  exit 1
fi
# This fork's rules go in above a playbook's first step rather than as patches on its prose,
# which upstream rewrites too often for a patch to hold.
# usage: insert_rule <playbook> <snippet> <rule name>
insert_rule() {
  local playbook="$skills/poteto-mode/playbooks/$1.md" snippet="$here/$2"
  local heading lead
  heading="$(head -n1 "$playbook")"
  lead="$(head -n1 "$snippet" | grep -oE '^\*\*[^*]+\*\*')"
  if [[ "$heading" != "### "* ]] || ! grep -q '^1\. ' "$playbook"; then
    echo "$1.md at t3-pstack $commit lost its heading or first step; update build.sh's $3 rule." >&2
    exit 1
  fi
  RULE="$(cat "$snippet")" perl -0pi -e 's/^(?=1\. )/$ENV{RULE}\n\n/m' "$playbook"
  grep -qF "$lead" "$playbook" || {
    echo "build.sh could not place the $3 rule in $1.md at t3-pstack $commit." >&2
    exit 1
  }
}
# A repository that writes down its own landing steps (megpt-mono's shipd) lands that way, ahead of any queue.
insert_rule shipping repo-landing-guide.md repo-landing-guide
# Neither upstream lands through a Trunk or Graphite merge queue.
insert_rule shipping merge-queue-landing.md merge-queue
# Upstream keeps a change, or promotes a variant, on the same run that picked it.
insert_rule hillclimb rerun-the-winner.md rerun-the-winner
insert_rule eval rerun-the-winner.md rerun-the-winner
cp "$here/github-merge-queue-label.sh" "$skills/poteto-mode/scripts/github-merge-queue-label.sh"
mkdir "$skills/poteto-mode/licenses"
cp "$tree"/LICENSE* "$tree"/NOTICE*.md "$skills/poteto-mode/licenses/"
# Only the skill directories ship, so the checks below see only them.
find "$scratch/pstack" -mindepth 1 -maxdepth 1 ! -name skills -exec rm -rf {} +

missing="$(
  { grep -rhoE '<plugin root>/[A-Za-z0-9_./-]*[A-Za-z0-9_/-]' "$skills" || true; } | sort -u | while read -r ref; do
    test -e "$scratch/pstack/${ref#<plugin root>/}" || echo "$ref"
  done
  { grep -rnoE --include='*.mjs' --include='*.js' --include='*.ts' 'new URL\("[^"]+", import\.meta\.url\)' "$skills" || true; } | while IFS=: read -r file _ ref; do
    rel="$(sed -E 's/new URL\("([^"]+)".*/\1/' <<<"$ref")"
    target="$(cd "$(dirname "$file")" && realpath -m "$rel")"
    case "$target" in "$skills"/*) test -e "$target" || echo "$file reads $rel" ;; *) echo "$file reads $rel" ;; esac
  done
)"
if [ -n "$missing" ]; then
  printf 'Skills at t3-pstack %s read plugin files the flattened build lacks:\n%s\n' "$commit" "$missing" >&2
  exit 1
fi

rm -rf "$out"
mkdir -p "$out"
cp -R "$skills" "$out/skills"
echo "$(cat "$tree/VERSION") $commit"
