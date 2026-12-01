from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass, field
from datetime import timedelta
from pathlib import Path
from typing import Any

from .config import Config
from .model import Project, Thread, parse_timestamp, utcnow


@dataclass(slots=True)
class T3Snapshot:
    available: bool
    database: str
    projects: dict[str, Project] = field(default_factory=dict)
    threads: dict[str, Thread] = field(default_factory=dict)
    worktree_threads: dict[str, list[str]] = field(default_factory=dict)
    active_thread_ids: set[str] = field(default_factory=set)
    storage_settings: dict[str, Any] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)

    def thread(self, thread_id: str) -> Thread | None:
        return self.threads.get(thread_id)

    def project(self, project_id: str) -> Project | None:
        return self.projects.get(project_id)

    def is_task_active(self, thread_id: str, now=None, recent_hours: int = 24) -> bool:
        thread = self.threads.get(thread_id)
        if thread is None:
            return False
        return self._thread_active(thread, now or utcnow(), recent_hours)

    def task_retired(self, thread_id: str) -> bool:
        thread = self.threads.get(thread_id)
        if thread is None:
            return False
        return thread.retired

    def threads_for_worktree(self, path: str) -> list[Thread]:
        return [self.threads[tid] for tid in self.worktree_threads.get(path, []) if tid in self.threads]

    def _thread_active(self, thread: Thread, now, recent_hours: int) -> bool:
        if thread.deleted or thread.archived:
            return False
        if thread.active_run or thread.pending_request:
            return True
        if thread.session_cwds:
            # A live provider session in this worktree is enough to protect it.
            return True
        if thread.updated_at and now - thread.updated_at < timedelta(hours=recent_hours):
            return True
        return False


def _decode_json(raw: Any) -> dict[str, Any]:
    if not raw:
        return {}
    try:
        value = json.loads(raw)
        return value if isinstance(value, dict) else {}
    except (TypeError, ValueError):
        return {}


def _read_settings(base: Path) -> tuple[dict[str, Any], list[str]]:
    warnings: list[str] = []
    path = base / "userdata" / "settings.json"
    try:
        data = json.loads(path.read_text())
    except FileNotFoundError:
        return {}, [f"T3 settings not found at {path}"]
    except (OSError, ValueError) as exc:
        return {}, [f"could not read T3 settings at {path}: {exc}"]
    cleanup = data.get("storageCleanup")
    if not isinstance(cleanup, dict):
        return {}, warnings
    return cleanup, warnings


def load_t3_snapshot(config: Config) -> T3Snapshot:
    base = Path(config.paths.base_dir)
    db_path = base / "userdata" / "statev2.sqlite"
    storage_settings, warnings = _read_settings(base)
    if not db_path.exists():
        return T3Snapshot(
            available=False,
            database=str(db_path),
            storage_settings=storage_settings,
            warnings=[*warnings, f"T3 state database not found at {db_path}"],
        )

    snapshot = T3Snapshot(
        available=True,
        database=str(db_path),
        storage_settings=storage_settings,
        warnings=warnings,
    )
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=5)
    except sqlite3.Error as exc:
        snapshot.available = False
        snapshot.warnings.append(f"could not open T3 state database read-only: {exc}")
        return snapshot

    try:
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA query_only = ON")
        _load_projects(conn, snapshot)
        _load_threads(conn, snapshot)
        _load_runs(conn, snapshot)
        _load_sessions(conn, snapshot)
        _load_runtime_requests(conn, snapshot)
    except sqlite3.Error as exc:
        snapshot.warnings.append(f"could not read T3 state database: {exc}")
    finally:
        conn.close()

    now = utcnow()
    for thread in snapshot.threads.values():
        if snapshot._thread_active(thread, now, config.retention.recent_protection_hours):
            snapshot.active_thread_ids.add(thread.id)
    for thread in snapshot.threads.values():
        if thread.worktree_path:
            snapshot.worktree_threads.setdefault(thread.worktree_path, []).append(thread.id)
    return snapshot


def _load_projects(conn: sqlite3.Connection, snapshot: T3Snapshot) -> None:
    rows = conn.execute(
        "SELECT project_id, title, workspace_root, deleted_at FROM projection_projects"
    ).fetchall()
    for row in rows:
        snapshot.projects[row["project_id"]] = Project(
            id=row["project_id"],
            title=row["title"] or "",
            workspace_root=row["workspace_root"] or "",
            deleted=bool(row["deleted_at"]),
        )


def _load_threads(conn: sqlite3.Connection, snapshot: T3Snapshot) -> None:
    rows = conn.execute(
        """
        SELECT thread_id, project_id, title, created_at, updated_at, archived_at, deleted_at,
               payload_json
        FROM orchestration_v2_projection_threads
        """
    ).fetchall()
    for row in rows:
        payload = _decode_json(row["payload_json"])
        snapshot.threads[row["thread_id"]] = Thread(
            id=row["thread_id"],
            project_id=row["project_id"],
            title=row["title"] or "",
            worktree_path=payload.get("worktreePath") or None,
            branch=payload.get("branch") or None,
            created_at=parse_timestamp(row["created_at"]),
            updated_at=parse_timestamp(row["updated_at"]),
            settled_at=parse_timestamp(payload.get("settledAt")),
            archived=bool(row["archived_at"]) or bool(payload.get("archivedAt")),
            deleted=bool(row["deleted_at"]) or bool(payload.get("deletedAt")),
        )


def _load_runs(conn: sqlite3.Connection, snapshot: T3Snapshot) -> None:
    rows = conn.execute(
        """
        SELECT thread_id, ordinal, status
        FROM orchestration_v2_projection_runs
        ORDER BY thread_id, ordinal
        """
    ).fetchall()
    latest: dict[str, tuple[int, str]] = {}
    for row in rows:
        current = latest.get(row["thread_id"])
        ordinal = int(row["ordinal"] or 0)
        if current is None or ordinal >= current[0]:
            latest[row["thread_id"]] = (ordinal, row["status"] or "")
    for thread_id, (_, status) in latest.items():
        if thread_id in snapshot.threads:
            snapshot.threads[thread_id].latest_run_status = status


def _load_sessions(conn: sqlite3.Connection, snapshot: T3Snapshot) -> None:
    rows = conn.execute(
        "SELECT thread_id, status, payload_json FROM orchestration_v2_projection_provider_sessions"
    ).fetchall()
    for row in rows:
        thread = snapshot.threads.get(row["thread_id"])
        if thread is None:
            continue
        payload = _decode_json(row["payload_json"])
        cwd = payload.get("cwd")
        if row["status"] == "running" and isinstance(cwd, str) and cwd:
            thread.session_cwds = tuple(sorted({*thread.session_cwds, cwd}))


def _load_runtime_requests(conn: sqlite3.Connection, snapshot: T3Snapshot) -> None:
    rows = conn.execute(
        "SELECT thread_id FROM orchestration_v2_projection_runtime_requests WHERE status = 'pending'"
    ).fetchall()
    for row in rows:
        thread = snapshot.threads.get(row["thread_id"])
        if thread is not None:
            thread.pending_request = True
