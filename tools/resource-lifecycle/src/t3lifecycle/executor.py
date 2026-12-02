from __future__ import annotations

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
from .docker import CommandRunner, DockerClient
from .model import (
    Decision,
    DockerInventory,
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
    plan_worktrees,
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
        plan.warnings.extend(plan.caches.warnings)

    inventory_summary: dict[str, Any] = {}
    if docker:
        client = DockerClient(runner)
        inventory = client.inventory(measure_volumes=include_sizes)
        plan.warnings.extend(inventory.errors)
        plan.warnings.extend(inventory.warnings)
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
            "cleanup threshold reached but storage.auto_cleanup is false; "
            "only automatic cleanup is disabled"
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
    # Reinspect after inventory before starting the sweep. Recheck again at
    # each command, after its own safety checks and measurements.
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

    # Keep the full audit visible: every decision is reported, executed or not.
    for decision in plan.decisions:
        report.add(decision)

    if mode == "automatic" and not config.storage.auto_cleanup:
        report.notes.append("automatic cleanup disabled by storage.auto_cleanup")
        for decision in report.decisions:
            if decision.outcome == "planned":
                decision.outcome = "kept"
                decision.reason += " (not executed: automatic cleanup disabled)"
    elif dry_run:
        for decision in report.decisions:
            if decision.outcome == "planned":
                decision.reason += " [dry-run]"
    elif plan.level in {"routine", "aggressive", "critical"} and _level_rank(
        apply_threshold.level
    ) >= _level_rank(plan.level):
        _execute(config, runner, plan, report, include_sizes=include_sizes)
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
    if not dry_run or mode == "automatic":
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


def _execute(
    config: Config, runner: CommandRunner, plan: Plan, report: Report, *, include_sizes: bool,
) -> None:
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
            _execute_one(config, runner, plan, report, decision, include_sizes=include_sizes)
        except Exception as exc:  # noqa: BLE001 - a single failure must not stop the sweep
            decision.outcome = "failed"
            decision.error = str(exc)[:2000]
        if decision.outcome == "failed":
            report.errors.append(
                f"{decision.kind} {decision.name}: {decision.error or 'unknown error'}"
            )


def _pressure_allows(config: Config, plan: Plan, decision: Decision) -> bool:
    current = evaluate(config, snapshot(config))
    if _level_rank(current.level) >= _level_rank(plan.level):
        return True
    _keep(decision, f"storage pressure fell to {current.level}; {current.reason}")
    return False

def _execute_one(
    config: Config,
    runner: CommandRunner,
    plan: Plan,
    report: Report,
    decision: Decision,
    *,
    include_sizes: bool = True,
) -> None:
    action = decision.action or ""
    if decision.kind in {"worktree", "volume", "scratch"}:
        _keep(decision, f"{decision.kind} removal is report-only; no command was run")
        return
    if decision.kind == "cache":
        if action == "remove-browser":
            _keep(decision, "Playwright removal is report-only; no command was run")
        else:
            execute_cache_decision(
                decision, runner, dry_run=False, include_sizes=include_sizes,
                before_action=lambda: _pressure_allows(config, plan, decision),
            )
        return
    if decision.kind == "build-cache":
        # Host-wide BuildKit pruning is not ownership-scoped; require fresh,
        # verified T3 state immediately before execution too.
        if _refresh_snapshot(config, plan) is None:
            decision.outcome = "kept"
            decision.reason = "T3 state could not be verified before BuildKit prune; skipping"
            return
        registry = Registry.load(config.registry_path)
        if registry.load_failed:
            plan.warnings.extend(registry.warnings)
            plan.docker_ok = False
            _keep(decision, "ownership registry could not be verified before BuildKit prune")
            return
        if _pressure_allows(config, plan, decision):
            _run_command(runner, decision)
        return
    if action.startswith("cmd:"):
        if _pressure_allows(config, plan, decision):
            _run_command(runner, decision)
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


def _refresh_docker_inventory(client: DockerClient, plan: Plan) -> DockerInventory | None:
    try:
        # Revalidation still checks the CLI inventory; volume backing stores are report-only.
        inventory = client.inventory(measure_volumes=False, probe_volumes=False)
    except Exception as exc:  # noqa: BLE001 - incomplete inventory must latch off Docker actions
        plan.docker_ok = False
        plan.warnings.append(f"could not refresh Docker inventory: {exc}")
        return None
    if inventory.errors:
        plan.docker_ok = False
        plan.warnings.extend(inventory.errors)
        return None
    return inventory


def _execute_docker(
    config: Config,
    runner: CommandRunner,
    plan: Plan,
    report: Report,
    decision: Decision,
) -> None:
    client = DockerClient(runner)
    inventory = _refresh_docker_inventory(client, plan)
    if inventory is None:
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
    elif decision.kind == "network":
        _execute_network(config, client, plan, live, decision, inventory, planned_identity)
    elif decision.kind == "image":
        _execute_image(config, client, plan, live, decision, inventory, planned_identity)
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
        if not _pressure_allows(config, plan, decision):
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
        post_inventory = _refresh_docker_inventory(client, plan)
        if post_inventory is None:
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
    if not _pressure_allows(config, plan, decision):
        return
    result = client.remove_container(container.id)
    _finish(result, decision)


def _execute_network(
    config: Config,
    client: DockerClient,
    plan: Plan,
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
    if not _pressure_allows(config, plan, decision):
        return
    result = client.remove_network(network.id)
    _finish(result, decision)


def _execute_image(
    config: Config,
    client: DockerClient,
    plan: Plan,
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
    if not _pressure_allows(config, plan, decision):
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
