#!/bin/sh
set -eu

state_dir="${T3CODE_HOME:-$HOME/.t3}/userdata"
db="$state_dir/statev2.sqlite"

# Seed image-bundled themes into this sandbox's upstream environment themes directory before t3 starts.
themes_dir="$state_dir/themes"
mkdir -p "$themes_dir"
for theme in /usr/local/share/t3/themes/*.json; do
  [ -f "$theme" ] || continue
  cp -f "$theme" "$themes_dir/$(basename "$theme")"
done

# Seed Executor as an always-loaded MCP server for Claude Code before t3 starts.
if [ -n "${T3CODE_WORKSPACE_MCP_TOKEN:-}" ] && command -v node >/dev/null 2>&1; then
  (umask 077; node -e '
    const fs = require("fs");
    const path = "/root/.claude.json";
    let config = {};
    try { config = JSON.parse(fs.readFileSync(path, "utf8")); }
    catch { if (fs.existsSync(path)) process.exit(0); }
    config.mcpServers = config.mcpServers || {};
    config.mcpServers.executor = {
      type: "http",
      url: process.env.PLANA_EXECUTOR_MCP_URL || "https://executor-next.planasolutions.ai/mcp",
      headers: { Authorization: "Bearer " + process.env.T3CODE_WORKSPACE_MCP_TOKEN },
      alwaysLoad: true,
    };
    fs.writeFileSync(path, JSON.stringify(config, null, 2));
    fs.chmodSync(path, 0o600);
  ') || echo "failed to seed Claude Executor MCP config" >&2
fi

# Runs a command until a TERM, restarting it whenever it exits: Daytona does not restart a CMD
# that exits.
supervise() {
  child=""
  trap 'if [ -n "$child" ]; then kill -TERM "$child" 2>/dev/null || true; wait "$child" 2>/dev/null || true; fi; exit 0' TERM
  while :; do
    "$@" &
    child=$!
    wait "$child" && code=0 || code=$?
    echo "$* exited with code $code; restarting" >&2
    sleep 2
  done
}

# Execs a backup tool with the account's R2 credentials, which the credentials Worker mints per
# request. Only the AWS_* names stay out of t3, so agents' own AWS tools don't pick them up: the
# token is in the sandbox env, and the boundary is the account's own prefix, not the process.
with_r2() {
  exec env AWS_CONTAINER_CREDENTIALS_FULL_URI="$PLANA_BACKUP_CREDENTIALS_URL" \
    AWS_CONTAINER_AUTHORIZATION_TOKEN="$PLANA_BACKUP_TOKEN" AWS_EC2_METADATA_DISABLED=true "$@"
}

t3_pid=""
litestream_pid=""
files_pid=""
# A TERM stops t3 first, then flushes the files and Litestream's last WAL frames to R2. A pause
# sends none and keeps the disk, so there the sync intervals bound what a lost sandbox can miss.
trap 'if [ -n "$t3_pid" ]; then kill -TERM "$t3_pid" 2>/dev/null || true; wait "$t3_pid" || true; fi
  if [ -n "$litestream_pid" ]; then
    kill "$files_pid" 2>/dev/null || true
    wait "$files_pid" || true
    sync_files
    kill -TERM "$litestream_pid" 2>/dev/null || true; wait "$litestream_pid" || true
  fi
  exit 0' TERM INT

# A sandbox with a backup but no database holds t3 until the restore: started empty, it would
# replicate over the account's history. Any other starts t3 at once rather than hold the wake.
if [ -f "$db" ] || [ -z "${PLANA_BACKUP_TOKEN:-}" ]; then
  supervise t3 "$@" &
  t3_pid=$!
fi

target=""
if [ -n "${PLANA_BACKUP_TOKEN:-}" ]; then
  # Retries rather than give up: a paused sandbox keeps its processes, so a wake does not rerun this.
  until target=$(curl -fsS --max-time 15 -H "Authorization: $PLANA_BACKUP_TOKEN" \
    "$PLANA_BACKUP_CREDENTIALS_URL" |
    jq -er '[.Bucket, .Endpoint, .Prefix] | select(all(type == "string" and . != "")) | @tsv'); do
    echo "backup credentials unreachable; retrying" >&2
    sleep 5
  done
fi

if [ -n "$target" ]; then
  tab=$(printf '\t')
  IFS="$tab" read -r bucket endpoint prefix <<EOF
$target
EOF
  replica="s3://$bucket/${prefix}statev2.sqlite?endpoint=$endpoint&region=auto"
  files_remote=":s3,provider=Cloudflare,env_auth=true,no_check_bucket=true,endpoint='$endpoint':$bucket/${prefix}files"
  sync_files() {
    # secrets/ holds the environment's signing key and relay link: without it a restored sandbox
    # comes up as a new environment the relay's existing link no longer matches.
    (with_r2 rclone sync "$state_dir" "$files_remote" --include /settings.json \
      --include /keybindings.json --include "/attachments/**" --include "/secrets/**") ||
      echo "file backup failed" >&2
  }

  if [ ! -f "$db" ]; then
    # Files first: Litestream renames the database into place last, so a database means the
    # restore finished.
    until (umask 077 && with_r2 rclone copy "$files_remote" "$state_dir") &&
      (with_r2 litestream restore -if-replica-exists -o "$db" "$replica"); do
      echo "restore from backup failed; retrying" >&2
      sleep 5
    done
  fi

  supervise with_r2 litestream replicate "$db" "$replica" &
  litestream_pid=$!
  # The sleep runs in the background so a TERM ends the loop at once, but never mid-sync.
  (trap 'exit 0' TERM; while sleep 60 & wait $!; do sync_files; done) &
  files_pid=$!
fi

if [ -z "$t3_pid" ]; then
  supervise t3 "$@" &
  t3_pid=$!
fi
wait
