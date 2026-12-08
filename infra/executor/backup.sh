#!/usr/bin/env bash
# Upstream supports no online backup: copy /app/data only while Executor is stopped.
set -euo pipefail
: "${EXECUTOR_UNIT:?}" "${DATA_DIR:?}" "${HEALTH_URL:?}" "${AGE_RECIPIENT:?}"
: "${R2_URL:?}" "${R2_ACCESS_KEY_ID:?}" "${R2_SECRET_ACCESS_KEY:?}"

if ! command -v age >/dev/null; then
  apt-get -o DPkg::Lock::Timeout=300 update -q
  DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y -q age
fi

stage=/var/lib/executor-backup
mkdir -p "$stage"
find "$stage" -mindepth 1 -delete
name="executor-$(date -u +%Y%m%dT%H%M%SZ).tar.zst.age"

trap 'systemctl start "$EXECUTOR_UNIT"' EXIT
trap 'exit 1' INT TERM
stopped=$(date +%s.%N)
systemctl stop "$EXECUTOR_UNIT"
tar -C "$DATA_DIR" --exclude=./lost+found -cf - . | zstd -q -T0 | age -r "$AGE_RECIPIENT" >"$stage/$name"
systemctl start "$EXECUTOR_UNIT"
for _ in $(seq 240); do
  curl -sf -o /dev/null --max-time 2 "$HEALTH_URL" && break
  sleep 0.5
done
curl -sf -o /dev/null --max-time 2 "$HEALTH_URL" || { echo "Executor is not healthy after the backup" >&2; exit 1; }
echo "Executor was down $(awk -v a="$stopped" -v b="$(date +%s.%N)" 'BEGIN { printf "%.1f", b - a }') s"

curl -sS --fail-with-body --retry 3 --max-time 900 --aws-sigv4 "aws:amz:auto:s3" \
  --user "$R2_ACCESS_KEY_ID:$R2_SECRET_ACCESS_KEY" --upload-file "$stage/$name" "$R2_URL/$name"
echo "Uploaded $name ($(stat -c %s "$stage/$name") bytes)"
find "$stage" -mindepth 1 -delete
