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
    scan_caches,
)
from .config import Config
from .docker import CommandRunner, DockerClient, dir_size
from .model import Decision, Report, StorageSnapshot, human_bytes, iso, utcnow
from .policy import (
    CleanupContext,
    plan_build_cache,
    plan_containers,
    plan_images,
    plan_networks,
    plan_volumes,
)
from .registry import Registry
from .reporting import format_summary, journal_decisions, send_alert, write_report
from .storage import evaluate, snapshot
from .t3state import T3Snapshot, load_t3_snapshot
from .worktrees import WorktreeAudit, audit_scratch, audit_worktrees, plan_worktrees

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
    state = T3Snapshot(available=False, database="")
    if docker or caches:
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
    plan.decisions.extend(audit_scratch(config, state))

    if caches:
        plan.caches = scan_caches(config, state)
        plan.decisions.extend(plan_caches(config, plan.caches, threshold.level))

    inventory_summary: dict[str, Any] = {}
    if docker:
        client = DockerClient(runner)
        inventory = client.inventory(measure_volumes=include_sizes)
        plan.warnings.extend(inventory.errors)
        plan.decisions.extend(plan_containers(ctx, inventory))
        plan.decisions.extend(plan_networks(ctx, inventory))
        plan.decisions.extend(plan_volumes(ctx, inventory))
        plan.decisions.extend(plan_images(ctx, inventory))
        plan.decisions.extend(plan_build_cache(ctx))
        inventory_summary = _inventory_summary(inventory)
    plan.inventory = {
        "threshold": plan.threshold,
        "docker": inventory_summary,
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


def _inventory_summary(inventory) -> dict[str, Any]:
    return {
        "containers": len(inventory.containers),
        "runningContainers": sum(1 for c in inventory.containers if c.state == "running"),
        "volumes": len(inventory.volumes),
        "unownedVolumes": sum(
            1 for v in inventory.volumes if v.labels.get("io.t3code.managed") != "true"
        ),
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

    report = Report(
        schema=SCHEMA,
        mode=mode,
        dry_run=dry_run,
        started_at=started,
        finished_at=started,
        storage_before=snapshot(config),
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
    elif plan.level in {"routine", "aggressive", "critical"}:
        _execute(config, runner, plan, report)
    else:
        for decision in report.decisions:
            if decision.outcome == "planned":
                decision.outcome = "kept"
                decision.reason += f" (not executed: {plan.level})"

    report.finished_at = utcnow()
    report.storage_after = snapshot(config)
    report.recompute_reclaimed()

    report_path: Path | None = None
    if not dry_run:
        report.errors.extend(send_alert(config, report))
        journal_decisions(config, report)
        try:
            report_path = write_report(config, report)
        except OSError as exc:
            report.errors.append(f"could not write report: {exc}")
    return ExecuteResult(report, plan, report_path)


def _refresh_snapshot(config: Config, plan: Plan) -> T3Snapshot:
    try:
        return load_t3_snapshot(config)
    except Exception as exc:  # noqa: BLE001 - never block cleanup safety on state reads
        plan.warnings.append(f"could not refresh T3 state before destructive action: {exc}")
        return plan.snapshot


def _execute(config: Config, runner: CommandRunner, plan: Plan, report: Report) -> None:
    for decision in report.decisions:
        if decision.outcome != "planned":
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
    if action.startswith("cmd:"):
        _run_command(runner, decision)
        return
    if action == "remove-orphan-worktree":
        _remove_worktree(config, decision)
        return
    if action == "remove-orphan-scratch":
        _remove_scratch(config, decision)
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


def _remove_worktree(config: Config, decision: Decision) -> None:
    target = Path(decision.name)
    root = Path(config.paths.worktrees_dir)
    if not _is_child_of(root, target):
        decision.outcome = "failed"
        decision.error = "refusing to delete a path outside the configured worktrees directory"
        return
    if not target.exists():
        decision.outcome = "removed"
        decision.reason += " (already absent)"
        return
    # Re-check cleanliness at the last moment.
    from .worktrees import git_dirty

    dirty, reason = git_dirty(CommandRunner(), str(target))
    if dirty:
        decision.outcome = "kept"
        decision.reason = f"worktree changed during cleanup: {reason}; not deleting"
        return
    size = dir_size(target)
    shutil.rmtree(target)
    decision.outcome = "removed"
    decision.bytes = size


def _remove_scratch(config: Config, decision: Decision) -> None:
    target = Path(decision.name)
    root = Path(config.paths.scratch_dir)
    if not _is_child_of(root, target):
        decision.outcome = "failed"
        decision.error = "refusing to delete a path outside the configured scratch directory"
        return
    if not target.exists():
        decision.outcome = "removed"
        decision.reason += " (already absent)"
        return
    size = dir_size(target)
    shutil.rmtree(target)
    decision.outcome = "removed"
    decision.bytes = size


def _is_child_of(root: Path, target: Path) -> bool:
    try:
        root_real = os.path.realpath(root)
        target_real = os.path.realpath(target)
        return root_real != target_real and os.path.commonpath([root_real, target_real]) == root_real
    except ValueError:
        return False


def _execute_docker(
    config: Config,
    runner: CommandRunner,
    plan: Plan,
    report: Report,
    decision: Decision,
) -> None:
    # Re-read live state so a session or container that became active after planning
    # is never removed by a stale decision.
    live = _refresh_snapshot(config, plan)
    if decision.task_id and decision.task_id in live.active_thread_ids:
        decision.outcome = "kept"
        decision.reason = "task became active after planning; skipping"
        return

    client = DockerClient(runner)
    inventory = client.inventory(measure_volumes=False)
    if inventory.errors:
        raise RuntimeError("; ".join(inventory.errors[:3]))

    if decision.kind == "container":
        container = next((c for c in inventory.containers if c.name == decision.name), None)
        if container is None:
            decision.outcome = "removed"
            decision.reason += " (already absent)"
            return
        if container.state == "running":
            decision.outcome = "kept"
            decision.reason = "container is running now; skipping"
            return
        result = client.remove_container(container.id)
        _finish(result, decision)
    elif decision.kind == "volume":
        volume = next((v for v in inventory.volumes if v.name == decision.name), None)
        if volume is None:
            decision.outcome = "removed"
            decision.reason += " (already absent)"
            return
        if volume.in_use_by:
            decision.outcome = "kept"
            decision.reason = f"volume became attached to {', '.join(volume.in_use_by)}; skipping"
            return
        if volume.content_kind.startswith(("postgres", "redis", "mysql")) and not (
            config.safety.allow_data_volume_removal
        ):
            decision.outcome = "kept"
            decision.reason = "data volume requires safety.allow_data_volume_removal=true"
            return
        result = client.remove_volume(volume.name)
        _finish(result, decision)
    elif decision.kind == "network":
        network = next((n for n in inventory.networks if n.name == decision.name), None)
        if network is None:
            decision.outcome = "removed"
            decision.reason += " (already absent)"
            return
        if network.containers:
            decision.outcome = "kept"
            decision.reason = "network has containers attached now; skipping"
            return
        result = client.remove_network(network.id)
        _finish(result, decision)
    elif decision.kind == "image":
        image_id = str(decision.metadata.get("id") or "")
        image = next((i for i in inventory.images if i.id == image_id), None)
        if image is None:
            decision.outcome = "removed"
            decision.reason += " (already absent)"
            return
        if image.in_use_by:
            decision.outcome = "kept"
            decision.reason = f"image is used by {', '.join(image.in_use_by)}; skipping"
            return
        result = client.remove_image(image.id)
        _finish(result, decision)
    else:
        decision.outcome = "failed"
        decision.error = f"unknown docker decision kind {decision.kind!r}"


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
