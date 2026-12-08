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

# Runs a command until a TERM, restarting it whenever it exits: Daytona does not restart a CMD
# that exits.
supervise() {
  child=""
  trap 'if [ -n "$child" ]; then kill -TERM "$child" 2>/dev/null || true; wait "$child" 2>/dev/null || true; fi; exit 0' TERM
  while :; do
    "$@" &
    child=$!
    wait "$child" && code=0 || code=$?
    echo "$1 exited with code $code; restarting" >&2
    sleep 2
  done
}

# Execs a backup tool with the account's R2 credentials, which the credentials Worker mints per
# request; t3 and its agents don't get them, so their own AWS tools see no foreign credentials.
with_r2() {
  exec env AWS_CONTAINER_CREDENTIALS_FULL_URI="$PLANA_BACKUP_CREDENTIALS_URL" \
    AWS_CONTAINER_AUTHORIZATION_TOKEN="$PLANA_BACKUP_TOKEN" AWS_EC2_METADATA_DISABLED=true "$@"
}

target=""
if [ -n "${PLANA_BACKUP_TOKEN:-}" ]; then
  tries=0
  until target=$(curl -fsS --max-time 15 -H "Authorization: $PLANA_BACKUP_TOKEN" \
    "$PLANA_BACKUP_CREDENTIALS_URL" | jq -er '[.Bucket, .Endpoint, .Prefix] | @tsv'); do
    tries=$((tries + 1))
    # A sandbox without a database waits: started empty, it would replicate over the account's history.
    if [ -f "$db" ] && [ "$tries" -ge 6 ]; then
      echo "backup credentials unreachable; t3 runs without backup until the next boot" >&2
      target=""
      break
    fi
    sleep 5
  done
fi

if [ -n "$target" ]; then
  tab=$(printf '\t')
  IFS="$tab" read -r bucket endpoint prefix <<EOF
$target
EOF
  cat >/etc/litestream.yml <<EOF
dbs:
  - path: $db
    replica:
      type: s3
      bucket: $bucket
      path: ${prefix}statev2.sqlite
      endpoint: $endpoint
      region: auto
      force-path-style: true
      sign-payload: true
      sync-interval: 1s
EOF
  files_remote=":s3,provider=Cloudflare,env_auth=true,no_check_bucket=true,endpoint='$endpoint':$bucket/${prefix}files"
  sync_files() {
    (with_r2 rclone sync "$state_dir" "$files_remote" --include /settings.json \
      --include /keybindings.json --include "/attachments/**") || echo "file backup failed" >&2
  }

  if [ ! -f "$db" ]; then
    mkdir -p "$state_dir"
    until rm -f "$db.restoring" &&
      (with_r2 litestream restore -if-replica-exists -o "$db.restoring" "$db") &&
      (with_r2 rclone copy "$files_remote" "$state_dir"); do
      echo "restore from backup failed; retrying" >&2
      sleep 5
    done
    if [ -f "$db.restoring" ]; then
      mv "$db.restoring" "$db"
      echo "restored $db from backup" >&2
    fi
  fi

  supervise with_r2 litestream replicate &
  litestream_pid=$!
  (while sleep 60; do sync_files; done) &
  files_pid=$!
fi

supervise t3 "$@" &
t3_pid=$!
# A TERM stops t3 first, then flushes the files and Litestream's last WAL frames to R2. Daytona's
# stop sends none, so there the sync intervals bound what a lost sandbox can miss.
trap 'kill -TERM "$t3_pid"; wait "$t3_pid" || true
  if [ -n "$target" ]; then
    kill "$files_pid" 2>/dev/null || true
    sync_files
    kill -TERM "$litestream_pid"; wait "$litestream_pid" || true
  fi
  exit 0' TERM INT
wait
