#!/usr/bin/env bash
set -euo pipefail

SRC_DIR="${MTALK_T3_SOURCE_DIR:-$HOME/.t3/userdata}"
DST_DIR="${MTALK_HOME:-$HOME/.mtalk}/userdata"
DRY_RUN=0
RELAUNCH="${MTALK_RELAUNCH:-1}"

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --no-relaunch) RELAUNCH=0 ;;
    *)
      echo "Usage: $0 [--dry-run] [--no-relaunch]" >&2
      exit 1
      ;;
  esac
done

SRC_DB="$SRC_DIR/statev2.sqlite"
DST_DB="$DST_DIR/statev2.sqlite"

if [ ! -f "$SRC_DB" ]; then
  echo "Source T3 Code database not found at $SRC_DB" >&2
  exit 1
fi

if [ ! -f "$DST_DB" ]; then
  echo "Target mTalk database not found at $DST_DB. Launch mTalk once first to initialize it." >&2
  exit 1
fi

WAS_RUNNING=0
if [ "$DRY_RUN" -eq 0 ] && pgrep -x "mTalk" >/dev/null 2>&1; then
  WAS_RUNNING=1
  echo "==> Quitting running mTalk before writing database..."
  osascript -e 'tell application id "com.markwai.mtalk" to quit' >/dev/null 2>&1 || true
  for _ in $(seq 1 20); do
    pgrep -x "mTalk" >/dev/null 2>&1 || break
    sleep 0.25
  done
  pkill -x "mTalk" >/dev/null 2>&1 || true
fi

if [ "$DRY_RUN" -eq 0 ]; then
  BACKUP_PATH="$DST_DB.pre-migrate.$(date +%Y%m%d-%H%M%S).bak"
  echo "==> Backing up existing mTalk database to $BACKUP_PATH"
  cp "$DST_DB" "$BACKUP_PATH"
fi

python3 - "$SRC_DIR" "$DST_DIR" "$DRY_RUN" <<'PY'
import json
import os
import shutil
import sqlite3
import sys

src_dir, dst_dir, dry_run_flag = sys.argv[1], sys.argv[2], sys.argv[3]
dry_run = dry_run_flag == "1"
src_db = os.path.join(src_dir, "statev2.sqlite")
dst_db = os.path.join(dst_dir, "statev2.sqlite")

# Read-only connection to T3 Code DB (safe while T3 Code is running in WAL mode).
src = sqlite3.connect(f"file:{src_db}?mode=ro", uri=True)
src.row_factory = sqlite3.Row

# 1. Compute full closure of live unsettled threads + run-fork sources + delegated children.
seed_rows = src.execute("""
    SELECT thread_id, project_id, title, default_provider, payload_json
    FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL
      AND archived_at IS NULL
      AND json_extract(payload_json, '$.settledAt') IS NULL
""").fetchall()

thread_ids = {r["thread_id"] for r in seed_rows}
frontier = set(thread_ids)

while frontier:
    placeholders = ",".join("?" for _ in frontier)
    batch = list(frontier)
    next_ids = set()

    # Run-fork ancestors (run forks render their source thread's history without copying it).
    for (fork_src,) in src.execute(
        f"""
        SELECT json_extract(payload_json, '$.forkedFrom.threadId')
        FROM orchestration_v2_projection_threads
        WHERE thread_id IN ({placeholders})
          AND json_extract(payload_json, '$.forkedFrom.type') = 'run'
          AND json_extract(payload_json, '$.forkedFrom.threadId') IS NOT NULL
        """,
        batch,
    ):
        if fork_src and fork_src not in thread_ids:
            next_ids.add(fork_src)

    # Pending merge-back transfer sources still read by live threads.
    for (transfer_src,) in src.execute(
        f"""
        SELECT source_thread_id
        FROM orchestration_v2_projection_context_transfers
        WHERE target_thread_id IN ({placeholders})
          AND type = 'merge_back'
          AND status = 'pending'
          AND source_thread_id IS NOT NULL
        """,
        batch,
    ):
        if transfer_src and transfer_src not in thread_ids:
            next_ids.add(transfer_src)

    thread_ids |= next_ids
    frontier = next_ids

thread_list = sorted(thread_ids)
placeholders = ",".join("?" for _ in thread_list)

if not thread_list:
    print("No unsettled live threads found in T3 Code.")
    sys.exit(0)

# Collect referenced projects.
project_ids = sorted({
    r[0]
    for r in src.execute(
        f"SELECT DISTINCT project_id FROM orchestration_v2_projection_threads WHERE thread_id IN ({placeholders}) AND project_id IS NOT NULL",
        thread_list,
    )
})
proj_placeholders = ",".join("?" for _ in project_ids)

# Collect Antigravity conversation/session IDs referenced by migrated threads.
ag_session_ids = set()
for (pid, pjson) in src.execute(
    f"""
    SELECT provider_thread_id, payload_json
    FROM orchestration_v2_projection_provider_threads
    WHERE thread_id IN ({placeholders})
      AND (provider LIKE 'antigravity%' OR driver = 'antigravity')
    """,
    thread_list,
):
    if pid:
        ag_session_ids.add(pid)
    try:
        payload = json.loads(pjson) if pjson else {}
        native_ref = payload.get("nativeThreadRef")
        if isinstance(native_ref, dict):
            native_id = native_ref.get("nativeId")
            if isinstance(native_id, str) and native_id:
                ag_session_ids.add(native_id)
        for key in ("externalSessionId", "sessionId", "providerThreadId", "conversationId"):
            val = payload.get(key)
            if isinstance(val, str) and val:
                ag_session_ids.add(val)
    except Exception:
        pass

for (rjson,) in src.execute(
    f"""
    SELECT resume_cursor_json
    FROM provider_session_runtime
    WHERE thread_id IN ({placeholders})
      AND provider_name LIKE 'antigravity%'
      AND resume_cursor_json IS NOT NULL
    """,
    thread_list,
):
    try:
        cur = json.loads(rjson)
        if isinstance(cur, dict):
            for key in ("sessionId", "conversationId", "externalSessionId", "threadId"):
                val = cur.get(key)
                if isinstance(val, str) and val:
                    ag_session_ids.add(val)
    except Exception:
        pass

top_level_count = sum(1 for r in seed_rows if not r["thread_id"].startswith("thread:delegated-task:"))
print(f"Found {len(seed_rows)} live unsettled threads ({top_level_count} top-level), {len(thread_list)} total with fork/child closure, across {len(project_ids)} projects.")

# Count matching attachments.
src_att_dir = os.path.join(src_dir, "attachments")
dst_att_dir = os.path.join(dst_dir, "attachments")
matching_attachments = []
if os.path.isdir(src_att_dir):
    prefixes = tuple(f"{tid}-" for tid in thread_list)
    for fname in os.listdir(src_att_dir):
        if fname.startswith(prefixes):
            matching_attachments.append(fname)

print(f"Matching attachments: {len(matching_attachments)}, Antigravity session IDs: {len(ag_session_ids)}")

if dry_run:
    print("Dry run complete — no changes written.")
    sys.exit(0)

# Open destination DB and attach source read-only for fast, atomic copy.
dst = sqlite3.connect(dst_db)
dst.execute("PRAGMA foreign_keys = OFF;")
dst.execute("PRAGMA busy_timeout = 10000;")

def common_cols(table: str) -> list[str]:
    scols = [r[1] for r in src.execute(f'PRAGMA table_info("{table}")')]
    dcols = {r[1] for r in dst.execute(f'PRAGMA table_info("{table}")')}
    return [c for c in scols if c in dcols]

def copy_rows(table: str, where_sql: str, params: list[str]) -> int:
    cols = common_cols(table)
    if not cols:
        return 0
    col_list = ", ".join(f'"{c}"' for c in cols)
    qmarks = ", ".join("?" for _ in cols)
    rows = src.execute(f'SELECT {col_list} FROM "{table}" WHERE {where_sql}', params).fetchall()
    if not rows:
        return 0
    before = dst.total_changes
    dst.executemany(
        f'INSERT OR IGNORE INTO "{table}" ({col_list}) VALUES ({qmarks})',
        [tuple(r) for r in rows],
    )
    return dst.total_changes - before

PROJECT_TABLES = [
    "projection_projects",
    "task_folders",
    "issue_tracker_bindings",
    "layout_command_approvals",
]

# Ordered so triggers on runs/turn_items/messages populate count & FTS tables automatically.
THREAD_TABLES = [
    "orchestration_v2_projection_threads",
    "orchestration_v2_projection_runs",
    "orchestration_v2_projection_run_attempts",
    "orchestration_v2_projection_nodes",
    "orchestration_v2_projection_messages",
    "orchestration_v2_projection_turn_items",
    "orchestration_v2_turn_item_positions",
    "orchestration_v2_projection_plans",
    "orchestration_v2_projection_subagents",
    "orchestration_v2_projection_checkpoints",
    "orchestration_v2_projection_checkpoint_scopes",
    "orchestration_v2_projection_context_handoffs",
    "orchestration_v2_projection_provider_sessions",
    "orchestration_v2_projection_provider_session_bindings",
    "orchestration_v2_projection_provider_threads",
    "orchestration_v2_projection_provider_turns",
    "orchestration_v2_projection_runtime_requests",
    "mcp_app_model_context",
    "projection_thread_pull_requests",
    "projection_thread_sessions",
    "provider_session_runtime",
]

with dst:
    totals = {}
    if project_ids:
        for tbl in PROJECT_TABLES:
            n = copy_rows(tbl, f"project_id IN ({proj_placeholders})", project_ids)
            if n:
                totals[tbl] = n

    for tbl in THREAD_TABLES:
        n = copy_rows(tbl, f"thread_id IN ({placeholders})", thread_list)
        if n:
            totals[tbl] = n

    n_transfers = copy_rows(
        "orchestration_v2_projection_context_transfers",
        f"source_thread_id IN ({placeholders}) OR target_thread_id IN ({placeholders})",
        thread_list + thread_list,
    )
    if n_transfers:
        totals["orchestration_v2_projection_context_transfers"] = n_transfers

    # Neutralize any in-flight/running state copied from a live T3 Code session so mTalk
    # never auto-resumes agents or collides with T3 Code's active provider writers on boot.
    dst.execute(
        f"DELETE FROM orchestration_v2_effect_outbox WHERE thread_id IN ({placeholders}) AND status IN ('pending', 'running')",
        thread_list,
    )
    for tbl, id_col, active_statuses, target_status in (
        ("orchestration_v2_projection_runs", "run_id", ("running", "queued", "starting", "preparing", "waiting"), "interrupted"),
        ("orchestration_v2_projection_run_attempts", "run_attempt_id", ("running", "queued", "starting", "preparing", "waiting"), "interrupted"),
        ("orchestration_v2_projection_nodes", "node_id", ("running", "pending", "waiting"), "interrupted"),
        ("orchestration_v2_projection_subagents", "subagent_id", ("running", "pending", "waiting"), "interrupted"),
        ("orchestration_v2_projection_provider_turns", "provider_turn_id", ("running", "starting", "pending"), "interrupted"),
        ("orchestration_v2_projection_provider_threads", "provider_thread_id", ("running", "starting"), "idle"),
        ("orchestration_v2_projection_provider_sessions", "provider_session_id", ("running", "starting", "ready", "idle", "warming"), "stopped"),
        ("orchestration_v2_projection_runtime_requests", "request_id", ("pending",), "cancelled"),
    ):
        st_marks = ",".join("?" for _ in active_statuses)
        dst.execute(
            f'UPDATE "{tbl}" SET status = ? WHERE thread_id IN ({placeholders}) AND status IN ({st_marks})',
            [target_status, *thread_list, *active_statuses],
        )
        cols = {r[1] for r in dst.execute(f'PRAGMA table_info("{tbl}")')}
        if "payload_json" in cols:
            for (row_id, pj) in dst.execute(
                f'SELECT "{id_col}", payload_json FROM "{tbl}" WHERE thread_id IN ({placeholders}) AND status = ?',
                [*thread_list, target_status],
            ).fetchall():
                try:
                    payload = json.loads(pj)
                except Exception:
                    continue
                if isinstance(payload, dict) and payload.get("status") in active_statuses:
                    payload["status"] = target_status
                    dst.execute(
                        f'UPDATE "{tbl}" SET payload_json = ? WHERE "{id_col}" = ?',
                        (json.dumps(payload), row_id),
                    )

dst.close()
src.close()

# Copy matching attachment files.
os.makedirs(dst_att_dir, exist_ok=True)
copied_att = 0
for fname in matching_attachments:
    src_f = os.path.join(src_att_dir, fname)
    dst_f = os.path.join(dst_att_dir, fname)
    if os.path.isfile(src_f) and not os.path.exists(dst_f):
        shutil.copy2(src_f, dst_f)
        copied_att += 1

# Copy matching Antigravity conversation DBs & brain dirs (for migrated Antigravity threads).
copied_ag = 0
src_ag_root = os.path.join(src_dir, "providers", "antigravity")
dst_ag_root = os.path.join(dst_dir, "providers", "antigravity")
if ag_session_ids and os.path.isdir(src_ag_root):
    for profile_hash in os.listdir(src_ag_root):
        src_acp = os.path.join(src_ag_root, profile_hash, "antigravity-acp")
        if not os.path.isdir(src_acp):
            continue
        dst_acp = os.path.join(dst_ag_root, profile_hash, "antigravity-acp")
        for sid in ag_session_ids:
            # Conversation sqlite db (+ wal/shm if present)
            src_conv = os.path.join(src_acp, "conversations", f"{sid}.db")
            if os.path.isfile(src_conv):
                os.makedirs(os.path.join(dst_acp, "conversations"), exist_ok=True)
                dst_conv = os.path.join(dst_acp, "conversations", f"{sid}.db")
                if not os.path.exists(dst_conv):
                    try:
                        c_src = sqlite3.connect(f"file:{src_conv}?mode=ro", uri=True)
                        c_dst = sqlite3.connect(dst_conv)
                        c_src.backup(c_dst)
                        c_dst.close()
                        c_src.close()
                    except sqlite3.OperationalError:
                        if os.path.exists(dst_conv):
                            os.remove(dst_conv)
                        for suffix in ("", "-wal", "-shm"):
                            if os.path.isfile(src_conv + suffix):
                                shutil.copy2(src_conv + suffix, dst_conv + suffix)
                    copied_ag += 1
            # Brain directory
            src_brain = os.path.join(src_acp, "brain", sid)
            dst_brain = os.path.join(dst_acp, "brain", sid)
            if os.path.isdir(src_brain) and not os.path.exists(dst_brain):
                os.makedirs(os.path.dirname(dst_brain), exist_ok=True)
                shutil.copytree(src_brain, dst_brain, symlinks=True)
                copied_ag += 1

print("Database rows inserted:")
for k, v in totals.items():
    print(f"  {k}: {v}")
print(f"Attachments copied: {copied_att}, Antigravity session artifacts copied: {copied_ag}")
PY

echo "==> Live T3 thread migration complete."
if [ "$DRY_RUN" -eq 0 ] && { [ "$WAS_RUNNING" -eq 1 ] || [ "$RELAUNCH" = "1" ]; }; then
  echo "==> Launching mTalk..."
  open -a /Applications/mTalk.app
fi
