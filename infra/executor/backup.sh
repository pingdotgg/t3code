#!/usr/bin/env bash
# Upstream supports no online backup: copy /app/data only while Executor is stopped.
set -euo pipefail
: "${EXECUTOR_UNIT:?}" "${DATA_DIR:?}" "${HEALTH_URL:?}" "${AGE_RECIPIENT:?}"
: "${R2_URL:?}" "${R2_ACCESS_KEY_ID:?}" "${R2_SECRET_ACCESS_KEY:?}"

if ! command -v age >/dev/null || ! command -v zstd >/dev/null; then
  apt-get -o DPkg::Lock::Timeout=300 update -q
  DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y -q age zstd
fi

stage=/var/lib/executor-backup
mkdir -p "$stage"
find "$stage" -mindepth 1 -delete
name="executor-$(date -u +%Y%m%dT%H%M%SZ).tar.zst.age"
ARCHIVE="$stage/$name"

# An unmounted disk would archive an empty directory that still looks like a fresh backup.
mountpoint -q "$DATA_DIR" || { echo "$DATA_DIR is not mounted" >&2; exit 1; }
trap 'rm -f "$ARCHIVE"; systemctl start "$EXECUTOR_UNIT"' EXIT
trap 'exit 1' INT TERM
stopped=$(date +%s.%N)
systemctl stop "$EXECUTOR_UNIT"
tar -C "$DATA_DIR" --exclude=./lost+found -cf - . | zstd -q -T0 | age -r "$AGE_RECIPIENT" >"$ARCHIVE"
systemctl start "$EXECUTOR_UNIT"
echo "Executor was stopped $(awk -v a="$stopped" -v b="$(date +%s.%N)" 'BEGIN { printf "%.1f", b - a }') s"

# Upload before the health check, so a restart that broke Executor still leaves this copy.
# Pass credentials via curl config on stdin so they never appear in process argv.
printf 'user = "%s:%s"\n' "$R2_ACCESS_KEY_ID" "$R2_SECRET_ACCESS_KEY" | \
  curl -sS --fail-with-body --retry 3 --max-time 900 --aws-sigv4 "aws:amz:auto:s3" \
    -K - --upload-file "$ARCHIVE" "$R2_URL/$name"
echo "Uploaded $name ($(stat -c %s "$ARCHIVE") bytes)"
rm -f "$ARCHIVE"
healthy=0
for _ in $(seq 240); do
  if curl -sf -o /dev/null --max-time 2 "$HEALTH_URL"; then
    healthy=1
    break
  fi
  sleep 0.5
done
if [ "$healthy" -ne 1 ]; then
  echo "Executor is not healthy after the backup" >&2
  exit 1
fi
[ -n "${EXECUTOR_BACKUP_HEALTHCHECK_URL:-}" ] && curl -fsS -m 10 "$EXECUTOR_BACKUP_HEALTHCHECK_URL" >/dev/null || true
