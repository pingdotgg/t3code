#!/usr/bin/env bash
# Swap an existing T3 Code install for this T4 fork while keeping its data.
# macOS and Linux. For Windows use scripts/migrate-to-t4.ps1.
#
# Build T4 on this machine first (same commit on every machine):
#   vp i && cp .env.example .env && vp run build:desktop
#
# Usage:
#   T4_SOURCE=/path/to/t4/checkout ./scripts/migrate-to-t4.sh [--dry-run]
set -euo pipefail

T4_SOURCE="${T4_SOURCE:?set T4_SOURCE to this checkout root}"
T3_HOME="${T3CODE_HOME:-$HOME/.t3}"
USERDATA="$T3_HOME/userdata"
DB="$USERDATA/statev2.sqlite"
BIN_DIR="${T3CODE_INSTALL_BIN_DIR:-$HOME/.local/bin}"
BACKUP_ROOT="${T4_BACKUP_DIR:-$HOME/.t4-backups}"
DRY_RUN=false
[ "${1:-}" = "--dry-run" ] && DRY_RUN=true

run() {
  if $DRY_RUN; then printf '[dry-run]'; printf ' %q' "$@"; printf '\n'; else "$@"; fi
}

sql_value() {
  node - "$DB" "$1" <<'NODE'
const { DatabaseSync } = require("node:sqlite");
const [path, sql] = process.argv.slice(2);
try {
  const db = new DatabaseSync(path, { readOnly: true });
  const row = db.prepare(sql).get();
  if (row) console.log(Object.values(row)[0]);
  db.close();
} catch {
  process.exit(1);
}
NODE
}

die() { printf 'migrate-to-t4: %s\n' "$*" >&2; exit 1; }

[ -x "$T4_SOURCE/apps/server/dist/bin.mjs" ] || [ -f "$T4_SOURCE/apps/server/dist/bin.mjs" ] \
  || die "T4 is not built at $T4_SOURCE (run: vp i && vp run build:desktop)"
[ -f "$DB" ] || die "no database at $DB"

# The newest migration in the checkout, so an upstream sync cannot leave this behind.
T4_MIGRATION_HEAD="$(node -p 'Math.max(...fs.readdirSync(process.argv[1]).map((name) => Number.parseInt(name, 10) || 0))' \
  "$T4_SOURCE/apps/server/src/persistence/Migrations")"

HEAD="$(sql_value 'SELECT MAX(migration_id) AS head FROM effect_sql_migrations' || true)"
[ -n "$HEAD" ] || die "cannot read migration history from $DB"
[ "$HEAD" -le "$T4_MIGRATION_HEAD" ] \
  || die "database migration head is $HEAD, newer than T4's $T4_MIGRATION_HEAD; update the fork first"

RUNNING_PID="$(node - "$USERDATA/server-runtime.json" <<'NODE' || true
const fs = require("node:fs");
try {
  const runtime = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  if (runtime.pid) console.log(runtime.pid);
} catch {}
NODE
)"
if [ -n "$RUNNING_PID" ] && kill -0 "$RUNNING_PID" 2>/dev/null; then
  die "a T3 server is still running (pid $RUNNING_PID); stop its service and quit the desktop app first"
fi

printf 'Database head: %s. T4 head: %s.\n' "$HEAD" "$T4_MIGRATION_HEAD"
printf 'T3 home: %s\nBackup root: %s\n' "$T3_HOME" "$BACKUP_ROOT"

STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP="$BACKUP_ROOT/$STAMP"
run mkdir -p "$BACKUP"
run cp -a "$USERDATA" "$BACKUP/userdata"
printf 'Data backed up to %s/userdata\n' "$BACKUP"

STATUS="$("$BIN_DIR/t3" service status 2>/dev/null || true)"
case "$STATUS" in
  *"not installed"*) ;;
  *"Status:"*) run "$BIN_DIR/t3" service uninstall ;;
esac

# Mirror the official installer layout so `t3 service install` resolves the real target.
VERSION_DIR="$T3_HOME/runtime/versions/t4"
run mkdir -p "$VERSION_DIR"
if $DRY_RUN; then
  printf '[dry-run] write %s/t3 shim\n' "$VERSION_DIR"
else
  printf '#!/bin/sh\nexec node "%s" "$@"\n' "$T4_SOURCE/apps/server/dist/bin.mjs" \
    > "$VERSION_DIR/t3"
  chmod +x "$VERSION_DIR/t3"
fi
run ln -sfn "$VERSION_DIR/t3" "$BIN_DIR/t3"
run "$BIN_DIR/t3" --version
run "$BIN_DIR/t3" service install

cat <<EOF

Done. Check with: $BIN_DIR/t3 status
T4 should record migration $T4_MIGRATION_HEAD and keep every thread and setting.

Do not run 't3 update' or the in-app update button: it would replace T4 with an
upstream T3 release. Rebuild from this checkout to upgrade.

Rollback: $BIN_DIR/t3 service uninstall; rm -f "$BIN_DIR/t3"
  cp -a "$BACKUP/userdata" "$USERDATA"   # after moving the T4 userdata aside
  curl -fsSL https://t3.codes/install.sh | sh
EOF
