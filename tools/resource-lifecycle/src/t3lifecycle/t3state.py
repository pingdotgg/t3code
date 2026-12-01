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
    # True only when every required table was read successfully. A partially read
    # snapshot is treated as unavailable for destructive decisions.
    complete: bool = False
    projects: dict[str, Project] = field(default_factory=dict)
    threads: dict[str, Thread] = field(default_factory=dict)
    worktree_threads: dict[str, list[str]] = field(default_factory=dict)
    active_thread_ids: set[str] = field(default_factory=set)
    storage_settings: dict[str, Any] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)

    @property
    def verified(self) -> bool:
        return self.available and self.complete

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
        if not self.verified:
            return False
        thread = self.threads.get(thread_id)
        if thread is None:
            return False
        return thread.retired and not thread.live_activity

    def threads_for_worktree(self, path: str) -> list[Thread]:
        return [self.threads[tid] for tid in self.worktree_threads.get(path, []) if tid in self.threads]

    def _thread_active(self, thread: Thread, now, recent_hours: int) -> bool:
        # Live activity wins over retirement state. An archived or deleted thread
        # can still have a running turn, a pending request, or a live provider
        # session, and those resources must stay protected.
        if thread.live_activity:
            return True
        if thread.deleted or thread.archived:
            return False
        if thread.updated_at and now - thread.updated_at < timedelta(hours=recent_hours):
            return True
        return False


def task_is_retired(
    snapshot: T3Snapshot,
    task_id: str,
    *,
    now,
    recent_hours: int,
) -> bool:
    """Retirement check that fails closed on missing/incomplete state."""
    if not snapshot.verified:
        return False
    thread = snapshot.threads.get(task_id)
    if thread is None:
        return False
    if thread.live_activity or task_id in snapshot.active_thread_ids:
        return False
    if thread.retired:
        return True
    if thread.settled_at is not None:
        return (now - thread.settled_at).total_seconds() >= recent_hours * 3600
    return False


def _decode_json(raw: Any) -> dict[str, Any]:
    """Decode a projection payload, rejecting a valid JSON value of the wrong shape.

    A syntactically valid ``[]`` or ``null`` must not be treated as an empty
    object: for a thread that would silently drop its worktree reference.
    """
    if not raw:
        return {}
    try:
        value = json.loads(raw)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"projection payload is not valid JSON: {exc}") from exc
    if not isinstance(value, dict):
        raise ValueError(
            f"projection payload must be a JSON object, not {type(value).__name__}"
        )
    return value


def _read_settings(base: Path) -> tuple[dict[str, Any], list[str]]:
    warnings: list[str] = []
    path = base / "userdata" / "settings.json"
    try:
        data = json.loads(path.read_text())
    except FileNotFoundError:
        return {}, [f"T3 settings not found at {path}"]
    except (OSError, ValueError) as exc:
        return {}, [f"could not read T3 settings at {path}: {exc}"]
    if not isinstance(data, dict):
        return {}, [f"T3 settings at {path} must contain a JSON object"]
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
            complete=False,
            database=str(db_path),
            storage_settings=storage_settings,
            warnings=[*warnings, f"T3 state database not found at {db_path}"],
        )

    snapshot = T3Snapshot(
        available=False,
        complete=False,
        database=str(db_path),
        storage_settings=storage_settings,
        warnings=warnings,
    )
    try:
        # Build the URI with pathlib so characters such as '#' or '?' are
        # percent-encoded instead of being parsed as URI fragments.
        conn = sqlite3.connect(
            f"{db_path.absolute().as_uri()}?mode=ro", uri=True, timeout=5
        )
    except sqlite3.Error as exc:
        snapshot.warnings.append(f"could not open T3 state database read-only: {exc}")
        return snapshot

    try:
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA query_only = ON")
        # One read transaction so every table comes from the same snapshot even if
        # T3 writes while this audit is running.
        conn.execute("BEGIN")
        _load_projects(conn, snapshot)
        _load_threads(conn, snapshot)
        _load_runs(conn, snapshot)
        _load_sessions(conn, snapshot)
        _load_runtime_requests(conn, snapshot)
    except (sqlite3.Error, KeyError, TypeError, ValueError) as exc:
        # Do not expose a partially populated snapshot: a table that failed to
        # read could make a live thread look retired.
        snapshot.projects.clear()
        snapshot.threads.clear()
        snapshot.worktree_threads.clear()
        snapshot.active_thread_ids.clear()
        snapshot.warnings.append(f"could not read complete T3 state: {exc}")
        return snapshot
    finally:
        conn.close()

    snapshot.available = True
    snapshot.complete = True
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
        worktree_path = payload.get("worktreePath")
        if worktree_path is not None and not isinstance(worktree_path, str):
            # A non-string path would become a dict key outside the loader's
            # error scope and crash the audit with TypeError.
            raise ValueError(
                f"thread {row['thread_id']!r} worktreePath must be a string or null"
            )
        snapshot.threads[row["thread_id"]] = Thread(
            id=row["thread_id"],
            project_id=row["project_id"],
            title=row["title"] or "",
            worktree_path=worktree_path or None,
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
        # Match the server's projection query (`status != 'stopped'`): a session
        # in starting/ready/running/waiting/error may still own a live runtime.
        # Without the in-memory isLive check available here, keep the task
        # protected unless the session is explicitly stopped.
        if str(row["status"] or "") != "stopped":
            thread.session_running = True
            if isinstance(cwd, str) and cwd:
                thread.session_cwds = tuple(sorted({*thread.session_cwds, cwd}))


def _load_runtime_requests(conn: sqlite3.Connection, snapshot: T3Snapshot) -> None:
    rows = conn.execute(
        "SELECT thread_id FROM orchestration_v2_projection_runtime_requests WHERE status = 'pending'"
    ).fetchall()
    for row in rows:
        thread = snapshot.threads.get(row["thread_id"])
        if thread is not None:
            thread.pending_request = True
