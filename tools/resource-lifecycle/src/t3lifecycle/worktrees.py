from __future__ import annotations

import os
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from pathlib import Path
from typing import Iterable

from .config import Config
from .docker import CommandRunner, dir_size
from .model import Decision, WorktreeState, iso, parse_timestamp, utcnow
from .t3state import T3Snapshot


@dataclass(slots=True)
class WorktreeAudit:
    states: dict[str, WorktreeState] = field(default_factory=dict)
    orphans: list[str] = field(default_factory=list)
    project_roots: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


def _git(runner: CommandRunner, path: str, args: list[str], timeout: float = 30) -> tuple[bool, str]:
    result = runner.run(["git", "-C", path, *args], timeout=timeout)
    return result.ok, (result.stdout if result.ok else result.stderr)


def git_dirty(runner: CommandRunner, path: str) -> tuple[bool, str]:
    ok, output = _git(runner, path, ["rev-parse", "--is-inside-work-tree"])
    if not ok or output.strip() != "true":
        # Cleanliness must be positively proven. A path that is not a valid git
        # checkout is treated as dirty so it is never deleted on a failed probe.
        return True, "not a valid git checkout"
    ok, output = _git(
        runner,
        path,
        ["status", "--porcelain=v1", "-z", "--ignore-submodules=none", "--untracked-files=all"],
        timeout=60,
    )
    if not ok:
        return True, f"git status failed: {output.strip().splitlines()[0] if output.strip() else 'unknown'}"
    # NUL-separated records include rename sources, which are also changes; any byte means dirty.
    if output.strip("\x00").strip():
        count = len([item for item in output.split("\x00") if item])
        return True, f"uncommitted changes ({count} path{'s' if count != 1 else ''})"
    return False, "clean"


def is_linked_worktree(runner: CommandRunner, path: str) -> bool:
    git_path = Path(path) / ".git"
    if not git_path.is_file():
        return False
    try:
        text = git_path.read_text(errors="ignore").strip()
    except OSError:
        return False
    return text.startswith("gitdir: ")


def _mtime(path: Path) -> datetime | None:
    try:
        return datetime.fromtimestamp(path.stat().st_mtime, tz=utcnow().tzinfo)
    except OSError:
        return None


def _inside(root: str, target: str) -> bool:
    try:
        root_real = os.path.realpath(root)
        target_real = os.path.realpath(target)
        return os.path.commonpath([root_real, target_real]) == root_real
    except ValueError:
        return False


def audit_worktrees(
    config: Config,
    snapshot: T3Snapshot,
    runner: CommandRunner,
    include_sizes: bool = True,
) -> WorktreeAudit:
    audit = WorktreeAudit()
    if not snapshot.verified:
        # Without a complete reference list every worktree would look like an
        # orphan. Fail closed instead of planning any worktree deletion.
        audit.warnings.append(
            "T3 state is missing, unavailable, or incomplete; skipping worktree orphan detection"
        )
        return audit
    root = Path(config.paths.worktrees_dir)
    project_roots = {
        os.path.realpath(project.workspace_root)
        for project in snapshot.projects.values()
        if project.workspace_root
    }
    audit.project_roots = sorted(project_roots)
    referenced = set(snapshot.worktree_threads)

    now = utcnow()
    for path in sorted(referenced):
        target = Path(path)
        exists = target.is_dir()
        thread_ids = tuple(snapshot.worktree_threads.get(path, []))
        active = tuple(tid for tid in thread_ids if tid in snapshot.active_thread_ids)
        if not exists:
            audit.states[path] = WorktreeState(
                path=path,
                exists=False,
                is_git_worktree=False,
                dirty=False,
                dirty_reason="missing",
                thread_ids=thread_ids,
                active_thread_ids=active,
                referenced=True,
                mtime=None,
                size_bytes=0,
            )
            continue
        dirty, dirty_reason = git_dirty(runner, path)
        size = dir_size(target) if include_sizes else None
        audit.states[path] = WorktreeState(
            path=path,
            exists=True,
            is_git_worktree=is_linked_worktree(runner, path),
            dirty=dirty,
            dirty_reason=dirty_reason,
            thread_ids=thread_ids,
            active_thread_ids=active,
            referenced=True,
            mtime=_mtime(target),
            size_bytes=size,
        )

    if not root.exists():
        return audit

    # Only managed child folders are candidates. Never inspect the filesystem root or a project root.
    candidates: list[Path] = []
    try:
        for child in root.iterdir():
            if not child.is_dir() or child.is_symlink():
                continue
            candidates.append(child)
            if not (child / ".git").exists():
                # T3 nests worktrees one level under a project folder.
                try:
                    for nested in child.iterdir():
                        if nested.is_dir() and not nested.is_symlink() and nested.name.startswith("t3-"):
                            candidates.append(nested)
                except OSError:
                    continue
    except OSError as exc:
        audit.warnings.append(f"cannot read worktrees directory {root}: {exc}")
        return audit

    referenced_real = {os.path.realpath(path) for path in referenced}
    for candidate in candidates:
        real = os.path.realpath(candidate)
        if real in referenced_real or any(_inside(ref, real) for ref in referenced_real):
            continue
        if real in project_roots or any(_inside(project, real) for project in project_roots):
            continue
        if any(_inside(real, ref) for ref in referenced_real if ref != real):
            continue
        audit.orphans.append(str(candidate))
        if candidate.is_dir():
            audit.states.setdefault(
                str(candidate),
                WorktreeState(
                    path=str(candidate),
                    exists=True,
                    is_git_worktree=is_linked_worktree(runner, str(candidate)),
                    dirty=git_dirty(runner, str(candidate))[0],
                    dirty_reason=git_dirty(runner, str(candidate))[1],
                    thread_ids=(),
                    active_thread_ids=(),
                    referenced=False,
                    mtime=_mtime(candidate),
                    size_bytes=dir_size(candidate) if include_sizes else None,
                ),
            )
    return audit


def plan_worktrees(
    config: Config,
    audit: WorktreeAudit,
    snapshot: T3Snapshot,
    now: datetime | None = None,
) -> list[Decision]:
    now = now or utcnow()
    decisions: list[Decision] = []
    for path, state in sorted(audit.states.items()):
        if not state.referenced:
            age_days = (now - state.mtime).total_seconds() / 86400 if state.mtime else float("inf")
            if state.dirty:
                decisions.append(
                    Decision(
                        "worktree",
                        path,
                        "kept",
                        f"orphan has {state.dirty_reason}; not deleting uncommitted work",
                        bytes=state.size_bytes or 0,
                    )
                )
                continue
            if age_days < config.retention.worktree_orphan_days:
                decisions.append(
                    Decision(
                        "worktree",
                        path,
                        "kept",
                        f"orphan is {age_days:.1f} days old; retention is {config.retention.worktree_orphan_days} days",
                        bytes=state.size_bytes or 0,
                    )
                )
                continue
            if not state.is_git_worktree:
                decisions.append(
                    Decision(
                        "worktree",
                        path,
                        "kept",
                        "path is not a linked git worktree; refusing filesystem deletion",
                        bytes=state.size_bytes or 0,
                    )
                )
                continue
            if config.safety.worktree_mode == "report":
                decisions.append(
                    Decision(
                        "worktree",
                        path,
                        "kept",
                        "orphan worktree detected; T3 Code reports orphans without deleting them (worktree_mode=report)",
                        bytes=state.size_bytes or 0,
                    )
                )
            else:
                decisions.append(
                    Decision(
                        "worktree",
                        path,
                        "planned",
                        f"orphan is {age_days:.1f} days old and clean",
                        bytes=state.size_bytes or 0,
                        action="remove-orphan-worktree",
                    )
                )
            continue

        if not state.exists:
            decisions.append(
                Decision(
                    "worktree",
                    path,
                    "kept",
                    "worktree path is missing; databases and volumes are not treated as disposable",
                    task_id=state.thread_ids[0] if state.thread_ids else "",
                )
            )
            continue
        if state.protected:
            reason = (
                f"active session/thread: {', '.join(state.active_thread_ids)}"
                if state.active_thread_ids
                else state.dirty_reason
            )
            decisions.append(
                Decision(
                    "worktree",
                    path,
                    "kept",
                    reason,
                    bytes=state.size_bytes or 0,
                    task_id=state.thread_ids[0] if state.thread_ids else "",
                )
            )
            continue
        decisions.append(
            Decision(
                "worktree",
                path,
                "kept",
                "idle worktree is owned by T3 Code's built-in StorageCleanup; this tool does not compete with it",
                bytes=state.size_bytes or 0,
                task_id=state.thread_ids[0] if state.thread_ids else "",
            )
        )
    return decisions


def audit_scratch(config: Config, snapshot: T3Snapshot) -> list[Decision]:
    root = Path(config.paths.scratch_dir)
    decisions: list[Decision] = []
    if not snapshot.verified:
        # Scratch folders can themselves be referenced worktrees (for threads with
        # no project). Without complete state, nothing is safe to classify.
        return decisions
    if not root.exists():
        return decisions
    referenced = {os.path.realpath(path) for path in snapshot.worktree_threads}
    now = utcnow()
    try:
        children = [child for child in root.iterdir() if child.is_dir() and not child.is_symlink()]
    except OSError:
        return decisions
    for child in children:
        real = os.path.realpath(child)
        if real in referenced:
            continue
        if any(_inside(real, ref) or _inside(ref, real) for ref in referenced):
            continue
        mtime = _mtime(child)
        age_days = (now - mtime).total_seconds() / 86400 if mtime else float("inf")
        size = dir_size(child)
        if age_days < config.retention.scratch_orphan_days:
            reason = f"orphan scratch is {age_days:.1f} days old; retention is {config.retention.scratch_orphan_days} days"
            outcome = "kept"
        elif config.safety.scratch_mode == "report":
            reason = "orphan scratch folder; T3 Code owns scratch cleanup (scratch_mode=report)"
            outcome = "kept"
        else:
            reason = f"orphan scratch folder is {age_days:.1f} days old"
            outcome = "planned"
        decisions.append(
            Decision(
                "scratch",
                str(child),
                outcome,  # type: ignore[arg-type]
                reason,
                bytes=size,
                action="remove-orphan-scratch" if outcome == "planned" else "",
            )
        )
    return decisions
