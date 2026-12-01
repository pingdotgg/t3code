from __future__ import annotations

import os
import shutil
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any

from .caches import (
    CacheScan,
    execute_cache_decision,
    plan_caches,
    playwright_referenced_dirs,
    scan_caches,
)
from .config import Config
from .docker import CommandRunner, DockerClient, dir_size
from .model import (
    Decision,
    Ownership,
    Report,
    human_bytes,
    ownership_problem,
    resource_identity,
    utcnow,
)
from .policy import (
    REMOVABLE_CONTAINER_STATES,
    CleanupContext,
    plan_build_cache,
    plan_containers,
    plan_images,
    plan_networks,
    plan_volumes,
    is_data_volume,
    resolve_ownership,
)
from .registry import Registry
from .reporting import format_summary, journal_decisions, send_alert, write_report
from .storage import evaluate, snapshot
from .t3state import T3Snapshot, load_t3_snapshot, task_is_retired
from .worktrees import (
    WorktreeAudit,
    audit_scratch,
    audit_worktrees,
    git_dirty,
    is_linked_worktree,
    mtime as worktree_mtime,
    plan_worktrees,
    remove_linked_worktree,
)

SCHEMA = 1


@dataclass(slots=True)
class Plan:
    config: Config
    snapshot: T3Snapshot
    registry: Registry
    worktrees: WorktreeAudit
    caches: CacheScan
    level: str
    threshold: dict[str, Any]
    decisions: list[Decision] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    inventory: dict[str, Any] = field(default_factory=dict)
    docker_ok: bool = True


@dataclass(slots=True)
class ExecuteResult:
    report: Report
    plan: Plan
    report_path: Path | None = None


def build_plan(
    config: Config,
    runner: CommandRunner,
    *,
    include_sizes: bool = True,
    docker: bool = True,
    caches: bool = True,
) -> Plan:
    """Read the host and produce decisions without mutating anything."""
    snapshot_before = snapshot(config)
    threshold = evaluate(config, snapshot_before)
    # Worktree and scratch scans need T3 state even when Docker and cache
    # inspection are disabled; the flags must not silently disable references.
    state = load_t3_snapshot(config)
    registry = Registry.load(config.registry_path)
    worktrees = audit_worktrees(config, state, runner, include_sizes=include_sizes)

    plan = Plan(
        config=config,
        snapshot=state,
        registry=registry,
        worktrees=worktrees,
        caches=CacheScan(),
        level=threshold.level,
        threshold={
            "level": threshold.level,
            "usedPercent": threshold.used_percent,
            "reason": threshold.reason,
            "warningPercent": config.storage.warning_percent,
            "routinePercent": config.storage.routine_percent,
            "aggressivePercent": config.storage.aggressive_percent,
            "criticalPercent": config.storage.critical_percent,
        },
    )
    plan.warnings.extend(state.warnings)
    plan.warnings.extend(worktrees.warnings)
    plan.warnings.extend(registry.warnings)

    ctx = CleanupContext(
        config=config,
        snapshot=state,
        registry=registry,
        worktrees=worktrees,
        level=threshold.level,
    )
    plan.decisions.extend(plan_worktrees(config, worktrees, state))
    plan.decisions.extend(audit_scratch(config, state, include_sizes=include_sizes))

    if caches:
        plan.caches = scan_caches(config, state, include_sizes=include_sizes)
        plan.decisions.extend(
            plan_caches(
                config,
                plan.caches,
                threshold.level,
                include_sizes=include_sizes,
            )
        )

    inventory_summary: dict[str, Any] = {}
    if docker:
        client = DockerClient(runner)
        inventory = client.inventory(measure_volumes=include_sizes)
        plan.warnings.extend(inventory.errors)
        plan.docker_ok = not inventory.errors
        if inventory.errors:
            # An incomplete listing can make attached volumes look unused. Disable
            # every Docker action for this sweep rather than acting on partial data.
            plan.warnings.append(
                "Docker inventory is incomplete; all Docker removal and prune "
                "actions are disabled for this sweep"
            )
        else:
            plan.decisions.extend(plan_containers(ctx, inventory))
            plan.decisions.extend(plan_networks(ctx, inventory))
            plan.decisions.extend(plan_volumes(ctx, inventory))
            plan.decisions.extend(plan_images(ctx, inventory))
            plan.decisions.extend(plan_build_cache(ctx))
        inventory_summary = _inventory_summary(inventory, registry, config)
        inventory_summary["complete"] = not inventory.errors
        inventory_summary["errors"] = list(inventory.errors)
    plan.inventory = {
        "threshold": plan.threshold,
        "docker": inventory_summary,
        "warnings": list(plan.warnings),
        "caches": [
            {"name": entry.name, "path": entry.path, "bytes": entry.bytes, "exists": entry.exists}
            for entry in plan.caches.entries
        ],
        "worktrees": {
            "referenced": sum(1 for state in worktrees.states.values() if state.referenced),
            "orphans": len(worktrees.orphans),
            "dirty": sum(1 for state in worktrees.states.values() if state.dirty),
        },
        "t3": {
            "database": state.database,
            "available": state.available,
            "complete": state.complete,
            "verified": state.verified,
            "projects": len(state.projects),
            "threads": len(state.threads),
            "activeThreads": len(state.active_thread_ids),
        },
    }

    if threshold.should_cleanup and not config.storage.auto_cleanup:
        plan.warnings.append(
            "cleanup threshold reached but storage.auto_cleanup is false; only reporting"
        )
    return plan


def _inventory_summary(inventory, registry: Registry, config: Config) -> dict[str, Any]:
    unowned_volumes = 0
    for volume in inventory.volumes:
        if resolve_ownership(config, registry, "volume", volume.name, volume.labels) is None:
            unowned_volumes += 1
    return {
        "containers": len(inventory.containers),
        "runningContainers": sum(1 for c in inventory.containers if c.state == "running"),
        "volumes": len(inventory.volumes),
        "unownedVolumes": unowned_volumes,
        "networks": len(inventory.networks),
        "images": len(inventory.images),
        "usage": inventory.usage,
    }


def run_cleanup(
    config: Config,
    *,
    mode: str = "manual",
    dry_run: bool | None = None,
    runner: CommandRunner | None = None,
    docker: bool = True,
    caches: bool = True,
    include_sizes: bool = True,
) -> ExecuteResult:
    runner = runner or CommandRunner()
    dry_run = config.safety.dry_run if dry_run is None else dry_run
    started = utcnow()
    plan = build_plan(config, runner, include_sizes=include_sizes, docker=docker, caches=caches)
    threshold = plan.threshold
    # Reinspect after inventory: planning may have taken long enough for pressure
    # to fall below the level that authorised the more aggressive actions.
    apply_storage = snapshot(config)
    apply_threshold = evaluate(config, apply_storage)

    report = Report(
        schema=SCHEMA,
        mode=mode,
        dry_run=dry_run,
        started_at=started,
        finished_at=started,
        storage_before=apply_storage,
        storage_after=None,
        threshold=threshold,
        inventory=plan.inventory,
        warnings=list(plan.warnings),
    )

    should_execute = config.storage.auto_cleanup or mode != "automatic"
    if not dry_run and not should_execute:
        report.notes.append("automatic cleanup disabled by storage.auto_cleanup")
        for decision in plan.decisions:
            report.add(decision)
        report.finished_at = utcnow()
        report.storage_after = snapshot(config)
        report.recompute_reclaimed()
        return ExecuteResult(report, plan)

    # Keep the full audit visible: every decision is reported, executed or not.
    for decision in plan.decisions:
        report.add(decision)

    if dry_run:
        for decision in report.decisions:
            if decision.outcome == "planned":
                decision.reason += " [dry-run]"
    elif plan.level in {"routine", "aggressive", "critical"} and _level_rank(
        apply_threshold.level
    ) >= _level_rank(plan.level):
        _execute(config, runner, plan, report)
    else:
        for decision in report.decisions:
            if decision.outcome == "planned":
                decision.outcome = "kept"
                if apply_threshold.level != plan.level:
                    decision.reason += (
                        f" (not executed: storage pressure fell to {apply_threshold.level})"
                    )
                else:
                    decision.reason += f" (not executed: {plan.level})"

    report.finished_at = utcnow()
    report.storage_after = snapshot(config)
    report.recompute_reclaimed()

    report_path: Path | None = None
    if not dry_run:
        # Execute-time refreshes append to plan.warnings after the report and
        # inventory copied it. Merge them before alerts/persistence so the skip
        # reason is not left without its underlying error.
        for warning in plan.warnings:
            if warning not in report.warnings:
                report.warnings.append(warning)
        if isinstance(report.inventory, dict):
            report.inventory["warnings"] = list(report.warnings)
        report.errors.extend(send_alert(config, report))
        # A journal failure must not hide actions that already happened; keep
        # writing the report with every outcome and surface the journal error.
        try:
            journal_decisions(config, report)
        except OSError as exc:
            report.errors.append(f"could not append action journal: {exc}")
        try:
            report_path = write_report(config, report)
        except OSError as exc:
            report.errors.append(f"could not write report: {exc}")
    return ExecuteResult(report, plan, report_path)


def _level_rank(level: str) -> int:
    return {"none": 0, "warning": 1, "routine": 2, "aggressive": 3, "critical": 4}.get(
        level, 0
    )


def _refresh_snapshot(config: Config, plan: Plan | None = None) -> T3Snapshot | None:
    """Read fresh T3 state or return None. Never reuse a stale planning snapshot."""
    try:
        live = load_t3_snapshot(config)
    except Exception as exc:  # noqa: BLE001 - fail closed on any state read error
        if plan is not None:
            plan.warnings.append(f"could not refresh T3 state before destructive action: {exc}")
        return None
    if not live.verified:
        if plan is not None:
            plan.warnings.append(
                "fresh T3 state is missing, unavailable, or incomplete; destructive action skipped"
            )
        return None
    return live


def _execute(config: Config, runner: CommandRunner, plan: Plan, report: Report) -> None:
    docker_kinds = {"container", "volume", "network", "image", "build-cache"}
    for decision in report.decisions:
        if decision.outcome != "planned":
            continue
        if decision.kind in docker_kinds and not plan.docker_ok:
            decision.outcome = "kept"
            decision.bytes = 0
            decision.reason = (
                "Docker inventory was incomplete; Docker actions are disabled "
                "for this sweep"
            )
            continue
        try:
            _execute_one(config, runner, plan, report, decision)
        except Exception as exc:  # noqa: BLE001 - a single failure must not stop the sweep
            decision.outcome = "failed"
            decision.error = str(exc)[:2000]
        if decision.outcome == "failed":
            report.errors.append(
                f"{decision.kind} {decision.name}: {decision.error or 'unknown error'}"
            )


def _execute_one(
    config: Config,
    runner: CommandRunner,
    plan: Plan,
    report: Report,
    decision: Decision,
) -> None:
    action = decision.action or ""
    if decision.kind == "cache":
        if action == "remove-browser":
            _remove_browser(config, plan, decision)
        else:
            # Native cache commands measure the affected path before and after,
            # so a successful exit code does not claim the whole cache.
            execute_cache_decision(decision, runner, dry_run=False)
        return
    if decision.kind == "build-cache":
        # Host-wide BuildKit pruning is not ownership-scoped; require fresh,
        # verified T3 state immediately before execution too.
        if _refresh_snapshot(config, plan) is None:
            decision.outcome = "kept"
            decision.reason = "T3 state could not be verified before BuildKit prune; skipping"
            return
        _run_command(runner, decision)
        return
    if action.startswith("cmd:"):
        _run_command(runner, decision)
        return
    if action == "remove-orphan-worktree":
        _remove_worktree(config, plan, decision)
        return
    if action == "remove-orphan-scratch":
        _remove_scratch(config, plan, decision)
        return
    if action.startswith("remove-") or action.startswith("stop-"):
        _execute_docker(config, runner, plan, report, decision)
        return
    decision.outcome = "failed"
    decision.error = f"unknown action {action!r}"


def _run_command(runner: CommandRunner, decision: Decision) -> None:
    import shlex

    argv = shlex.split(decision.action[4:])
    result = runner.run(argv, timeout=900)
    if result.ok:
        decision.outcome = "removed"
        decision.reason += " (completed)"
    else:
        decision.outcome = "failed"
        decision.error = (result.stderr or result.stdout).strip()[:2000]


def _path_referenced(snapshot: T3Snapshot, target: Path) -> str | None:
    target_real = os.path.realpath(target)
    for project in snapshot.projects.values():
        if project.workspace_root:
            root = os.path.realpath(project.workspace_root)
            if (
                root == target_real
                or _is_inside(target_real, root)
                or _is_inside(root, target_real)
            ):
                return f"project {project.id} uses this path as its workspace"
    for thread in snapshot.threads.values():
        if thread.worktree_path:
            ref = os.path.realpath(thread.worktree_path)
            if (
                ref == target_real
                or _is_inside(target_real, ref)
                or _is_inside(ref, target_real)
            ):
                return f"thread {thread.id} still references this path"
        for cwd in thread.session_cwds:
            if _is_inside(target_real, os.path.realpath(cwd)):
                return f"thread {thread.id} has a live session in this path"
    return None


def _is_inside(root: str, target: str) -> bool:
    try:
        return os.path.commonpath([root, target]) == root
    except ValueError:
        return False


def _remove_worktree(config: Config, plan: Plan, decision: Decision) -> None:
    target = Path(decision.name)
    root = Path(config.paths.worktrees_dir)
    if not _is_child_of(root, target):
        decision.outcome = "failed"
        decision.error = "refusing to delete a path outside the configured worktrees directory"
        return
    if not target.exists():
        decision.outcome = "kept"
        decision.bytes = 0
        decision.reason += " (already absent)"
        return
    live = _refresh_snapshot(config, plan)
    if live is None:
        decision.outcome = "kept"
        decision.reason = "T3 state could not be verified before worktree deletion; skipping"
        return
    reference = _path_referenced(live, target)
    if reference:
        decision.outcome = "kept"
        decision.reason = f"worktree became referenced during cleanup: {reference}"
        return
    if not is_linked_worktree(CommandRunner(), str(target)):
        decision.outcome = "kept"
        decision.reason = "path is not a linked git worktree; refusing filesystem deletion"
        return
    dirty, reason = git_dirty(CommandRunner(), str(target))
    if dirty:
        decision.outcome = "kept"
        decision.reason = f"worktree cleanliness could not be proven ({reason}); not deleting"
        return
    current = worktree_mtime(target)
    if current is None:
        decision.outcome = "kept"
        decision.reason = "worktree modification time is unknown; refusing to remove it"
        return
    age_days = (utcnow() - current).total_seconds() / 86400
    if age_days < config.retention.worktree_orphan_days:
        decision.outcome = "kept"
        decision.reason = (
            f"worktree is now {age_days:.1f} days old; retention is "
            f"{config.retention.worktree_orphan_days} days"
        )
        return
    size = dir_size(target)
    ok, output = remove_linked_worktree(CommandRunner(), str(target))
    if not ok:
        decision.outcome = "kept"
        decision.reason = f"git worktree remove refused: {output or 'unknown reason'}"
        return
    decision.outcome = "removed"
    decision.bytes = size


def _remove_scratch(config: Config, plan: Plan, decision: Decision) -> None:
    target = Path(decision.name)
    root = Path(config.paths.scratch_dir)
    if not _is_child_of(root, target):
        decision.outcome = "failed"
        decision.error = "refusing to delete a path outside the configured scratch directory"
        return
    if not target.exists():
        decision.outcome = "kept"
        decision.bytes = 0
        decision.reason += " (already absent)"
        return
    live = _refresh_snapshot(config, plan)
    if live is None:
        decision.outcome = "kept"
        decision.reason = "T3 state could not be verified before scratch deletion; skipping"
        return
    reference = _path_referenced(live, target)
    if reference:
        decision.outcome = "kept"
        decision.reason = f"scratch folder became referenced during cleanup: {reference}"
        return
    current = worktree_mtime(target)
    if current is None:
        decision.outcome = "kept"
        decision.reason = "scratch modification time is unknown; refusing to remove it"
        return
    age_days = (utcnow() - current).total_seconds() / 86400
    if age_days < config.retention.scratch_orphan_days:
        decision.outcome = "kept"
        decision.reason = (
            f"scratch folder is now {age_days:.1f} days old; retention is "
            f"{config.retention.scratch_orphan_days} days"
        )
        return
    size = dir_size(target)
    # Measurement can take time; re-read T3 afterwards so a folder registered
    # during the walk is observed before any deletion decision.
    live = _refresh_snapshot(config, plan)
    if live is None:
        decision.outcome = "kept"
        decision.reason = "T3 state could not be re-verified after measuring scratch; skipping"
        return
    reference = _path_referenced(live, target)
    if reference:
        decision.outcome = "kept"
        decision.reason = f"scratch folder became referenced during measurement: {reference}"
        return
    # T3 registers paths without a lock this tool can take, so a thread can still
    # claim the folder between this check and rmtree. Keep report-only and leave
    # removal to an operator who can confirm the folder is still unreferenced.
    decision.outcome = "kept"
    decision.bytes = 0
    decision.reason = (
        f"scratch removal cannot be coordinated with T3 path registration; "
        f"keeping {size} bytes and reporting it for manual removal"
    )


def _remove_browser(config: Config, plan: Plan, decision: Decision) -> None:
    """Remove one unreferenced Playwright revision with live revalidation.

    Planning runs before the Docker inventory; an active project may have started
    using the revision since. Re-read state and manifests immediately before the
    filesystem deletion, and never route the old plan straight to rmtree.
    """
    target = Path(decision.name)
    root = Path(config.paths.playwright_cache)
    if not _is_child_of(root, target):
        decision.outcome = "failed"
        decision.error = (
            "refusing to delete a path outside the configured Playwright cache"
        )
        return
    if target.is_symlink() or not target.is_dir():
        decision.outcome = "kept"
        decision.bytes = 0
        decision.reason += " (no longer a browser directory)"
        return
    live = _refresh_snapshot(config, plan)
    if live is None:
        decision.outcome = "kept"
        decision.reason = (
            "T3 state could not be verified before browser removal; skipping"
        )
        return
    referenced = playwright_referenced_dirs(live)
    if not referenced:
        decision.outcome = "kept"
        decision.reason = (
            "active project browser revisions could not be determined; keeping this browser"
        )
        return
    if target.name in referenced or any(
        target.name.startswith(name + "-") for name in referenced
    ):
        decision.outcome = "kept"
        decision.reason = "browser revision is now referenced by an active project"
        return
    current = worktree_mtime(target)
    if current is None:
        decision.outcome = "kept"
        decision.reason = "browser revision modification time is unknown; refusing to remove it"
        return
    age_days = (utcnow() - current).total_seconds() / 86400
    if age_days < config.retention.playwright_days:
        decision.outcome = "kept"
        decision.reason = (
            f"browser revision is now {age_days:.1f} days old; retention is "
            f"{config.retention.playwright_days} days"
        )
        return
    size = dir_size(target)
    try:
        shutil.rmtree(target)
    except OSError as exc:
        decision.outcome = "failed"
        decision.error = str(exc)[:2000]
        return
    decision.outcome = "removed"
    decision.bytes = size


def _is_child_of(root: Path, target: Path) -> bool:
    try:
        root_real = os.path.realpath(root)
        target_real = os.path.realpath(target)
        return root_real != target_real and os.path.commonpath([root_real, target_real]) == root_real
    except ValueError:
        return False


def _keep(decision: Decision, reason: str) -> None:
    if decision.metadata.get("stopped"):
        reason = (
            f"{reason} (container was stopped successfully; removal was skipped, "
            "so operator action is required)"
        )
    decision.outcome = "kept"
    decision.bytes = 0
    decision.reason = reason


def _ownership_changed(decision: Decision, ownership: Ownership) -> str | None:
    planned = decision.metadata.get("ownership")
    if not isinstance(planned, dict) or not planned:
        return "planned ownership metadata is missing"
    current = {
        "managed": str(ownership.managed).lower(),
        "owner": ownership.owner,
        "taskId": ownership.task_id,
        "resourceType": ownership.resource_type,
        "lifecycle": ownership.lifecycle,
        "source": ownership.source,
        "identity": ownership.identity,
    }
    for key, value in current.items():
        if planned.get(key) != value:
            return f"ownership changed during cleanup ({key})"
    return None


def _live_ownership(
    config: Config,
    kind: str,
    name: str,
    labels,
    identity: str,
) -> tuple[Ownership | None, str | None]:
    registry = Registry.load(config.registry_path)
    ownership = resolve_ownership(config, registry, kind, name, labels)
    if ownership is None:
        return None, "ownership disappeared during cleanup"
    if not ownership.verified and config.safety.require_verified_adoption:
        return None, "ownership is no longer verified"
    problem = ownership_problem(
        ownership,
        kind=kind,
        owner=config.labels.owner,
        identity=identity,
    )
    if problem:
        return None, f"ownership is no longer valid: {problem}"
    return ownership, None


def _age_too_young(
    created_at,
    *,
    retention_seconds: float,
    now,
) -> str | None:
    if created_at is None:
        return "creation time is unknown"
    age = (now - created_at).total_seconds()
    if age < retention_seconds:
        return f"age {age / 3600:.1f}h is below retention {retention_seconds / 3600:.1f}h"
    return None


def _execute_docker(
    config: Config,
    runner: CommandRunner,
    plan: Plan,
    report: Report,
    decision: Decision,
) -> None:
    client = DockerClient(runner)
    inventory = client.inventory(measure_volumes=False)
    if inventory.errors:
        # Latch the failure for the rest of the sweep: one incomplete inventory
        # must not let the next decision remove another resource or prune.
        plan.docker_ok = False
        _keep(
            decision,
            "Docker inventory is incomplete; all Docker removal and prune actions "
            "are disabled for this sweep",
        )
        return

    # Read T3 state *after* the Docker inventory. A task that resumes during the
    # inventory call must not be judged against the pre-inventory snapshot.
    live = _refresh_snapshot(config, plan)
    if live is None:
        _keep(
            decision,
            "T3 state could not be verified before deletion; destructive action skipped",
        )
        return

    planned_identity = str(decision.metadata.get("identity") or "")
    if not planned_identity:
        _keep(decision, "planned resource identity is missing; destructive action skipped")
        return

    if decision.kind == "container":
        _execute_container(config, client, plan, live, decision, inventory, planned_identity)
    elif decision.kind == "volume":
        _execute_volume(config, client, live, decision, inventory, planned_identity)
    elif decision.kind == "network":
        _execute_network(config, client, live, decision, inventory, planned_identity)
    elif decision.kind == "image":
        _execute_image(config, client, live, decision, inventory, planned_identity)
    else:
        decision.outcome = "failed"
        decision.error = f"unknown docker decision kind {decision.kind!r}"


def _task_still_retired(config: Config, live: T3Snapshot, task_id: str) -> bool:
    if not task_id:
        return False
    return task_is_retired(
        live,
        task_id,
        now=utcnow(),
        recent_hours=config.retention.recent_protection_hours,
    )


def _dirty_worktree_problem(live: T3Snapshot, task_id: str) -> str | None:
    """Re-probe the task worktree at apply time, not just at planning."""
    thread = live.threads.get(task_id)
    if thread is None or not thread.worktree_path:
        return None
    path = Path(thread.worktree_path)
    if not path.exists():
        return None
    dirty, reason = git_dirty(CommandRunner(), str(path))
    if not dirty:
        return None
    return (
        f"task worktree is no longer verifiably clean ({reason}); "
        "refusing to delete its resources"
    )


def _execute_container(
    config: Config,
    client: DockerClient,
    plan: Plan,
    live: T3Snapshot,
    decision: Decision,
    inventory,
    planned_identity: str,
) -> None:
    container = next((c for c in inventory.containers if c.name == decision.name), None)
    if container is None:
        _keep(decision, "container is already absent")
        return
    identity = resource_identity(
        "container",
        container.name,
        docker_id=container.id,
        created_at=container.created_at,
    )
    if identity != planned_identity:
        _keep(decision, "container identity changed during cleanup; a new container reused the name")
        return
    ownership, problem = _live_ownership(
        config, "container", container.name, container.labels, identity
    )
    if ownership is None:
        _keep(decision, problem or "ownership could not be verified")
        return
    changed = _ownership_changed(decision, ownership)
    if changed:
        _keep(decision, changed)
        return
    if not _task_still_retired(config, live, ownership.task_id):
        _keep(decision, "task is no longer verifiably retired")
        return
    dirty = _dirty_worktree_problem(live, ownership.task_id)
    if dirty:
        _keep(decision, dirty)
        return
    if container.state == "running":
        if not config.safety.stop_retired_running_containers:
            _keep(decision, "container is running now; skipping")
            return
        # Check retention before stopping: if the age check would fail, stopping
        # the container would leave it down for no benefit.
        too_young = _age_too_young(
            container.created_at,
            retention_seconds=config.retention.stopped_container_hours * 3600,
            now=utcnow(),
        )
        if too_young:
            _keep(decision, f"container no longer meets retention: {too_young}")
            return
        result = client.stop_container(container.id)
        if not result.ok:
            decision.outcome = "failed"
            decision.error = (result.stderr or result.stdout).strip()[:2000]
            return
        # The stop already changed host state. Record it independently of the
        # removal outcome so a later guard cannot hide that completed change.
        decision.metadata["stopped"] = True
        # Re-check after stopping: if the task became active, leave the container
        # stopped for the operator instead of removing it.
        post_inventory = client.inventory(measure_volumes=False)
        if post_inventory.errors:
            plan.docker_ok = False
            _keep(
                decision,
                "Docker inventory became incomplete while stopping the container; "
                "not removing",
            )
            return
        live_after_stop = _refresh_snapshot(config, plan)
        if live_after_stop is None or not _task_still_retired(
            config, live_after_stop, ownership.task_id
        ):
            _keep(decision, "task became active while stopping the container; not removing")
            return
        dirty_after_stop = _dirty_worktree_problem(live_after_stop, ownership.task_id)
        if dirty_after_stop:
            _keep(decision, dirty_after_stop)
            return
        # Stopping is a state change; revalidate Docker identity and ownership
        # again immediately before removal.
        container_after = next(
            (c for c in post_inventory.containers if c.name == container.name), None
        )
        if container_after is None:
            _keep(decision, "container is already absent after stopping")
            return
        identity_after = resource_identity(
            "container",
            container_after.name,
            docker_id=container_after.id,
            created_at=container_after.created_at,
        )
        if identity_after != planned_identity:
            _keep(
                decision,
                "container identity changed while stopping; a new container reused the name",
            )
            return
        ownership_after, problem = _live_ownership(
            config, "container", container_after.name, container_after.labels, identity_after
        )
        if ownership_after is None:
            _keep(
                decision,
                problem or "ownership could not be verified after stopping the container",
            )
            return
        changed = _ownership_changed(decision, ownership_after)
        if changed:
            _keep(decision, changed)
            return
        if container_after.state not in REMOVABLE_CONTAINER_STATES:
            _keep(
                decision,
                f"container state {container_after.state or 'unknown'!r} is not removable",
            )
            return
        ownership = ownership_after
        container = container_after
    elif container.state not in REMOVABLE_CONTAINER_STATES:
        _keep(
            decision,
            f"container state {container.state or 'unknown'!r} is not removable",
        )
        return
    too_young = _age_too_young(
        container.created_at,
        retention_seconds=config.retention.stopped_container_hours * 3600,
        now=utcnow(),
    )
    if too_young:
        _keep(decision, f"container no longer meets retention: {too_young}")
        return
    result = client.remove_container(container.id)
    _finish(result, decision)


def _execute_volume(
    config: Config,
    client: DockerClient,
    live: T3Snapshot,
    decision: Decision,
    inventory,
    planned_identity: str,
) -> None:
    volume = next((v for v in inventory.volumes if v.name == decision.name), None)
    if volume is None:
        _keep(decision, "volume is already absent")
        return
    identity = resource_identity(
        "volume",
        volume.name,
        docker_id=volume.instance_id,
        created_at=volume.created_at,
    )
    if identity != planned_identity:
        _keep(decision, "volume identity changed during cleanup; a new volume reused the name")
        return
    ownership, problem = _live_ownership(
        config, "volume", volume.name, volume.labels, identity
    )
    if ownership is None:
        _keep(decision, problem or "ownership could not be verified")
        return
    changed = _ownership_changed(decision, ownership)
    if changed:
        _keep(decision, changed)
        return
    if not _task_still_retired(config, live, ownership.task_id):
        _keep(decision, "task is no longer verifiably retired")
        return
    dirty = _dirty_worktree_problem(live, ownership.task_id)
    if dirty:
        _keep(decision, dirty)
        return
    if volume.in_use_by:
        _keep(decision, f"volume became attached to {', '.join(volume.in_use_by)}")
        return
    data_volume = is_data_volume(volume, ownership)
    if data_volume and not config.safety.allow_data_volume_removal:
        _keep(decision, "data volume requires safety.allow_data_volume_removal=true")
        return
    retention_days = (
        config.retention.data_volume_days if data_volume else config.retention.volume_days
    )
    too_young = _age_too_young(
        volume.created_at,
        retention_seconds=retention_days * 86400,
        now=utcnow(),
    )
    if too_young:
        _keep(decision, f"volume no longer meets retention: {too_young}")
        return
    # `docker volume rm` takes a name only. Docker offers no conditional delete
    # that would bind removal to the instance validated above, so a same-name
    # replacement created in this window could be deleted instead. Fail closed
    # and leave the volume for an operator who can confirm the instance.
    _keep(
        decision,
        "Docker volume removal is name-based and cannot be bound to the validated "
        f"volume instance; keeping {volume.name!r} for manual removal after "
        "confirming the volume",
    )


def _execute_network(
    config: Config,
    client: DockerClient,
    live: T3Snapshot,
    decision: Decision,
    inventory,
    planned_identity: str,
) -> None:
    network = next((n for n in inventory.networks if n.name == decision.name), None)
    if network is None:
        _keep(decision, "network is already absent")
        return
    identity = resource_identity(
        "network", network.name, docker_id=network.id, created_at=network.created_at
    )
    if identity != planned_identity:
        _keep(decision, "network identity changed during cleanup; a new network reused the name")
        return
    ownership, problem = _live_ownership(
        config, "network", network.name, network.labels, identity
    )
    if ownership is None:
        _keep(decision, problem or "ownership could not be verified")
        return
    changed = _ownership_changed(decision, ownership)
    if changed:
        _keep(decision, changed)
        return
    if not _task_still_retired(config, live, ownership.task_id):
        _keep(decision, "task is no longer verifiably retired")
        return
    dirty = _dirty_worktree_problem(live, ownership.task_id)
    if dirty:
        _keep(decision, dirty)
        return
    if network.containers:
        _keep(decision, "network now has attached containers")
        return
    too_young = _age_too_young(
        network.created_at,
        retention_seconds=config.retention.network_hours * 3600,
        now=utcnow(),
    )
    if too_young:
        _keep(decision, f"network no longer meets retention: {too_young}")
        return
    result = client.remove_network(network.id)
    _finish(result, decision)


def _execute_image(
    config: Config,
    client: DockerClient,
    live: T3Snapshot,
    decision: Decision,
    inventory,
    planned_identity: str,
) -> None:
    image_id = str(decision.metadata.get("id") or "")
    image = next((i for i in inventory.images if i.id == image_id), None)
    if image is None:
        _keep(decision, "image is already absent")
        return
    identity = resource_identity(
        "image", image.id, docker_id=image.id, created_at=image.created_at
    )
    if identity != planned_identity:
        _keep(decision, "image identity changed during cleanup")
        return
    ownership, problem = _live_ownership(
        config, "image", image.id, image.labels, identity
    )
    if ownership is None:
        _keep(decision, problem or "ownership could not be verified")
        return
    changed = _ownership_changed(decision, ownership)
    if changed:
        _keep(decision, changed)
        return
    if not _task_still_retired(config, live, ownership.task_id):
        _keep(decision, "task is no longer verifiably retired")
        return
    dirty = _dirty_worktree_problem(live, ownership.task_id)
    if dirty:
        _keep(decision, dirty)
        return
    if image.in_use_by:
        _keep(decision, f"image is used by {', '.join(image.in_use_by)}")
        return
    too_young = _age_too_young(
        image.created_at,
        retention_seconds=config.retention.image_days * 86400,
        now=utcnow(),
    )
    if too_young:
        _keep(decision, f"image no longer meets retention: {too_young}")
        return
    result = client.remove_image(image.id)
    _finish(result, decision)


def _finish(result, decision: Decision) -> None:
    if result.ok:
        decision.outcome = "removed"
        decision.reason += " (completed)"
    else:
        decision.outcome = "failed"
        decision.error = (result.stderr or result.stdout).strip()[:2000]


def print_report(report: Report) -> None:
    print(format_summary(report))


def summary_line(report: Report) -> str:
    before = report.storage_before.used_percent if report.storage_before else None
    after = report.storage_after.used_percent if report.storage_after else None
    return (
        f"{report.mode}: {before}% -> {after}%, "
        f"reclaimed {human_bytes(report.reclaimed_bytes)}, "
        f"removed {report.counts.get('removed', 0)}, "
        f"failed {report.counts.get('failed', 0)}"
    )
