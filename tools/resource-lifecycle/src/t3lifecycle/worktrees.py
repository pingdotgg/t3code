from __future__ import annotations

import os
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

from .config import Config
from .docker import CommandRunner, dir_size
from .model import Decision, WorktreeState, utcnow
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
        # Do not let a read-only audit refresh and write the index.
        ["--no-optional-locks", "status", "--porcelain=v1", "-z",
         "--ignore-submodules=none", "--untracked-files=all"],
        timeout=60,
    )
    if not ok:
        return True, f"git status failed: {output.strip().splitlines()[0] if output.strip() else 'unknown'}"
    # NUL-separated records include rename sources, which are also changes; any byte means dirty.
    if output.strip("\x00").strip():
        count = len([item for item in output.split("\x00") if item])
        return True, f"uncommitted changes ({count} path{'s' if count != 1 else ''})"
    return False, "clean"


def _registered_worktrees(runner: CommandRunner, path: str) -> list[str] | None:
    """Return Git's registered worktree paths, main worktree first.

    `--porcelain -z` keeps paths byte-exact, so a trailing space in a worktree
    name is not silently trimmed into another path. Older Git without `-z`
    returns None rather than guessing from trimmed line output.
    """
    ok, output = _git(runner, path, ["worktree", "list", "--porcelain", "-z"])
    if not ok:
        return None
    entries: list[str] = []
    for record in output.split("\x00\x00"):
        if not record:
            continue
        for field in record.split("\x00"):
            prefix = "worktree "
            if field.startswith(prefix):
                entries.append(field[len(prefix) :])
                break
    return entries


def is_linked_worktree(runner: CommandRunner, path: str) -> bool:
    """True only for a path Git itself registers as a linked worktree.

    A `.git` file with a `gitdir:` pointer is not sufficient: a standalone
    checkout created with `--separate-git-dir` also has one, but deleting it
    would remove a primary checkout rather than a disposable worktree.
    """
    git_path = Path(path) / ".git"
    if not git_path.is_file():
        return False
    try:
        text = git_path.read_text(errors="ignore").strip()
    except OSError:
        return False
    if not text.startswith("gitdir: "):
        return False
    entries = _registered_worktrees(runner, path)
    if not entries:
        return False
    target = os.path.realpath(path)
    registered = {os.path.realpath(entry) for entry in entries}
    if target not in registered:
        return False
    # The first entry is the main working tree; it is never an orphan worktree.
    if os.path.realpath(entries[0]) == target:
        return False
    return True


def remove_linked_worktree(runner: CommandRunner, path: str) -> tuple[bool, str]:
    """Remove a registered worktree through Git without --force.

    Git refuses when the worktree is locked, dirty, or otherwise protected. A
    refusal leaves it in place and is reported to the caller.
    """
    entries = _registered_worktrees(runner, path)
    if not entries:
        return False, "git worktree registration could not be read"
    target = os.path.realpath(path)
    if target == os.path.realpath(entries[0]):
        return False, "path is the main working tree, not a linked worktree"
    result = runner.run(
        ["git", "-C", entries[0], "worktree", "remove", path], timeout=120
    )
    output = (result.stderr or result.stdout).strip()
    return result.ok, output


def mtime(path: Path) -> datetime | None:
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
            mtime=mtime(target),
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
        if real in project_roots or any(
            _inside(project, real) or _inside(real, project) for project in project_roots
        ):
            continue
        if any(_inside(real, ref) for ref in referenced_real if ref != real):
            continue
        audit.orphans.append(str(candidate))
        if candidate.is_dir():
            dirty, dirty_reason = git_dirty(runner, str(candidate))
            audit.states.setdefault(
                str(candidate),
                WorktreeState(
                    path=str(candidate),
                    exists=True,
                    is_git_worktree=is_linked_worktree(runner, str(candidate)),
                    dirty=dirty,
                    dirty_reason=dirty_reason,
                    thread_ids=(),
                    active_thread_ids=(),
                    referenced=False,
                    mtime=mtime(candidate),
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
            if state.mtime is None:
                decisions.append(
                    Decision(
                        "worktree",
                        path,
                        "kept",
                        "orphan modification time is unknown; refusing to assume it is old",
                        bytes=state.size_bytes or 0,
                    )
                )
                continue
            age_days = (now - state.mtime).total_seconds() / 86400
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


def audit_scratch(
    config: Config, snapshot: T3Snapshot, *, include_sizes: bool = True
) -> list[Decision]:
    root = Path(config.paths.scratch_dir)
    decisions: list[Decision] = []
    if not snapshot.verified:
        # Scratch folders can themselves be referenced worktrees (for threads with
        # no project). Without complete state, nothing is safe to classify.
        return decisions
    if not root.exists():
        return decisions
    referenced = {os.path.realpath(path) for path in snapshot.worktree_threads}
    project_roots = {
        os.path.realpath(project.workspace_root)
        for project in snapshot.projects.values()
        if project.workspace_root
    }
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
        # A registered project can live directly under the scratch directory.
        if any(
            real == project or _inside(real, project) or _inside(project, real)
            for project in project_roots
        ):
            continue
        mtime_value = mtime(child)
        if mtime_value is None:
            decisions.append(
                Decision(
                    "scratch",
                    str(child),
                    "kept",
                    "orphan scratch modification time is unknown; refusing to assume it is old",
                    bytes=dir_size(child) if include_sizes else 0,
                )
            )
            continue
        age_days = (now - mtime_value).total_seconds() / 86400
        size = dir_size(child) if include_sizes else 0
        if age_days < config.retention.scratch_orphan_days:
            reason = f"orphan scratch is {age_days:.1f} days old; retention is {config.retention.scratch_orphan_days} days"
        else:
            reason = (
                "orphan scratch folder; automatic removal is report-only because "
                "T3 path registration cannot be coordinated"
            )
        outcome = "kept"
        decisions.append(
            Decision(
                "scratch",
                str(child),
                outcome,
                reason,
                bytes=size,
            )
        )
    return decisions
