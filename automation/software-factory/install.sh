#!/bin/sh
# Copies the Software Factory workflows into a T3 server's workflows folder.
#   automation/software-factory/install.sh [workflows-folder]
# The folder is $T3CODE_WORKFLOWS, else $T3CODE_HOME/workflows, else the argument; with none of
# them it stops rather than guess. Run as root, it installs as the service user (default thehub,
# or $SOFTWARE_FACTORY_USER) so the folder stays that user's.
set -eu

source_dir=$(cd "$(dirname "$0")" && pwd)
from_env=""
if [ -n "${T3CODE_WORKFLOWS:-}" ]; then
  from_env=$T3CODE_WORKFLOWS
elif [ -n "${T3CODE_HOME:-}" ]; then
  from_env=$T3CODE_HOME/workflows
fi
target=${from_env:-${1:-}}
if [ -z "$target" ]; then
  echo "Set T3CODE_WORKFLOWS or T3CODE_HOME, or pass the server's workflows folder." >&2
  exit 2
fi
if [ -n "$from_env" ] && [ -n "${1:-}" ] && [ "$1" != "$from_env" ]; then
  echo "The argument ($1) and the environment ($from_env) name different folders; use one." >&2
  exit 2
fi

service_user=${SOFTWARE_FACTORY_USER:-thehub}
if [ "$(id -u)" = 0 ] && id "$service_user" >/dev/null 2>&1; then
  # The folder is checked out under root's paths; hand the copy to the service user.
  staging=$(mktemp -d)
  cp "$source_dir/software-factory.ts" "$source_dir/install.sh" "$staging/"
  mkdir "$staging/lib"
  for file in "$source_dir"/lib/*.ts; do
    case "$file" in *.test.ts) ;; *) cp "$file" "$staging/lib/" ;; esac
  done
  chown -R "$service_user" "$staging"
  sudo -u "$service_user" env -i PATH="$PATH" sh "$staging/install.sh" "$target"
  rm -rf "$staging"
  exit 0
fi

mkdir -p "$target/lib"
for file in "$source_dir"/lib/*.ts; do
  case "$file" in *.test.ts) ;; *) cp "$file" "$target/lib/" ;; esac
done
# The definitions file goes last: the server reloads it as soon as it changes.
cp "$source_dir/software-factory.ts" "$target/software-factory.ts"

cat <<EOF
Installed the Software Factory into $target.
Next:
  1. Turn on Settings > Labs > Workflows on this server.
  2. t3 workflow hooks   (the software-factory-hook entry is trigger trusphere-work)
     Register the public URL for that hook in TruSphere (README.md: "Webhook").
  3. t3 workflow store set factory/project '"<t3code folder or project id>"'
     Then check the other store keys in README.md; factory/mode starts as "rehearsal".
EOF
