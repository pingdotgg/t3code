from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Iterable

from .config import Config
from .model import (
    Decision,
    DockerContainer,
    DockerImage,
    DockerInventory,
    DockerNetwork,
    DockerVolume,
    LabelSet,
    Ownership,
    Thread,
    age_seconds,
    human_bytes,
    iso,
    utcnow,
)
from .registry import Registry
from .t3state import T3Snapshot
from .worktrees import WorktreeAudit

DATA_ROLES = {"postgres", "postgresql", "redis", "mysql", "mariadb", "database", "db", "data"}
DATA_CONTENT_PREFIXES = ("postgres", "redis", "mysql", "leveldb")


@dataclass(slots=True)
class CleanupContext:
    config: Config
    snapshot: T3Snapshot
    registry: Registry
    worktrees: WorktreeAudit
    level: str = "routine"
    now: datetime = field(default_factory=utcnow)

    def thread(self, task_id: str) -> Thread | None:
        return self.snapshot.threads.get(task_id)

    def task_retired(self, task_id: str) -> bool:
        thread = self.thread(task_id)
        if thread is None:
            return False
        if thread.retired:
            return True
        if task_id in self.snapshot.active_thread_ids or thread.active_run or thread.pending_request:
            return False
        if thread.session_cwds:
            return False
        if thread.settled_at is not None:
            age = (self.now - thread.settled_at).total_seconds()
            return age >= self.config.retention.recent_protection_hours * 3600
        return False

    def task_dirty_worktree(self, task_id: str) -> str | None:
        thread = self.thread(task_id)
        if thread is None or not thread.worktree_path:
            return None
        state = self.worktrees.states.get(thread.worktree_path)
        if state is not None and state.dirty:
            return f"worktree has {state.dirty_reason}"
        return None

    def ownership_for(
        self,
        kind: str,
        name: str,
        labels: LabelSet,
    ) -> Ownership | None:
        labeled = Ownership.from_labels(labels, self.config.labels.prefix)
        if labeled.managed:
            return labeled
        # A compose project name is not ownership evidence: projects are user-named and
        # can coincidentally start with "t3-". Only explicit labels or an operator
        # adoption record count.
        entry = self.registry.get(kind, name)
        if entry is not None and entry.managed:
            return entry
        return None


def _age(created: datetime | None, now: datetime) -> float | None:
    """Age in seconds, or None when the creation time is unknown.

    Unknown age must never make a resource look old enough to delete.
    """
    if created is None:
        return None
    return age_seconds(created, now)


def plan_containers(ctx: CleanupContext, inventory: DockerInventory) -> list[Decision]:
    decisions: list[Decision] = []
    now = ctx.now
    for container in inventory.containers:
        ownership = ctx.ownership_for("container", container.name, container.labels)
        base = {
            "kind": "container",
            "name": container.name,
            "bytes": container.size_bytes,
            "task_id": ownership.task_id if ownership else "",
            "project_id": ownership.project_id if ownership else "",
        }
        if ownership is None:
            decisions.append(
                Decision(
                    **base,
                    outcome="kept",
                    reason="unowned container (no T3 ownership metadata); never deleted automatically",
                )
            )
            continue
        if not ownership.verified and ctx.config.safety.require_verified_adoption:
            decisions.append(
                Decision(
                    **base,
                    outcome="kept",
                    reason="ownership is unverified; adoption must be confirmed by an operator",
                )
            )
            continue
        task_id = ownership.task_id
        if task_id and task_id in ctx.snapshot.active_thread_ids:
            decisions.append(Decision(**base, outcome="kept", reason="task/session is active"))
            continue
        if task_id and task_id not in ctx.snapshot.threads:
            decisions.append(Decision(**base, outcome="kept", reason="task is unknown; refusing to guess"))
            continue
        if container.state == "running":
            if ctx.config.safety.stop_retired_running_containers and task_id and ctx.task_retired(task_id):
                decisions.append(
                    Decision(
                        **base,
                        outcome="planned",
                        reason="running container belongs to a retired task; configured to stop and remove",
                        action="stop-remove-container",
                    )
                )
            else:
                decisions.append(
                    Decision(
                        **base,
                        outcome="kept",
                        reason="container is running; cleanup only removes stopped managed containers",
                    )
                )
            continue
        age_seconds_value = _age(ownership.created_at or container.created_at, now)
        if age_seconds_value is None:
            decisions.append(
                Decision(**base, outcome="kept", reason="container creation time is unknown")
            )
            continue
        age_hours = age_seconds_value / 3600
        if age_hours < ctx.config.retention.stopped_container_hours:
            decisions.append(
                Decision(
                    **base,
                    outcome="kept",
                    reason=f"stopped container is {age_hours:.1f}h old; retention is {ctx.config.retention.stopped_container_hours}h",
                )
            )
            continue
        if task_id and not ctx.task_retired(task_id):
            decisions.append(Decision(**base, outcome="kept", reason="task is not retired"))
            continue
        dirty = ctx.task_dirty_worktree(task_id) if task_id else None
        if dirty:
            decisions.append(Decision(**base, outcome="kept", reason=dirty))
            continue
        decisions.append(
            Decision(
                **base,
                outcome="planned",
                reason="stopped managed container past retention",
                action="remove-container",
            )
        )
    return decisions


def plan_networks(ctx: CleanupContext, inventory: DockerInventory) -> list[Decision]:
    decisions: list[Decision] = []
    now = ctx.now
    for network in inventory.networks:
        if network.name in {"bridge", "host", "none"}:
            continue
        ownership = ctx.ownership_for("network", network.name, network.labels)
        base = {
            "kind": "network",
            "name": network.name,
            "task_id": ownership.task_id if ownership else "",
            "project_id": ownership.project_id if ownership else "",
        }
        if ownership is None:
            decisions.append(
                Decision(
                    **base,
                    outcome="kept",
                    reason="unowned network; never deleted automatically",
                )
            )
            continue
        if not ownership.verified and ctx.config.safety.require_verified_adoption:
            decisions.append(Decision(**base, outcome="kept", reason="ownership is unverified"))
            continue
        if network.containers:
            decisions.append(
                Decision(
                    **base,
                    outcome="kept",
                    reason=f"network still has {len(network.containers)} attached container(s)",
                )
            )
            continue
        age_seconds_value = _age(ownership.created_at or network.created_at, now)
        if age_seconds_value is None:
            decisions.append(
                Decision(**base, outcome="kept", reason="network creation time is unknown")
            )
            continue
        age_hours = age_seconds_value / 3600
        if age_hours < ctx.config.retention.network_hours:
            decisions.append(
                Decision(
                    **base,
                    outcome="kept",
                    reason=f"network is {age_hours:.1f}h old; retention is {ctx.config.retention.network_hours}h",
                )
            )
            continue
        if ownership.task_id and not ctx.task_retired(ownership.task_id):
            decisions.append(Decision(**base, outcome="kept", reason="task is not retired"))
            continue
        decisions.append(
            Decision(
                **base,
                outcome="planned",
                reason="unused managed network past retention",
                action="remove-network",
            )
        )
    return decisions


def _is_data_volume(volume: DockerVolume, ownership: Ownership) -> bool:
    if ownership.role.lower() in DATA_ROLES:
        return True
    return volume.content_kind.startswith(DATA_CONTENT_PREFIXES)


def plan_volumes(ctx: CleanupContext, inventory: DockerInventory) -> list[Decision]:
    decisions: list[Decision] = []
    now = ctx.now
    for volume in sorted(inventory.volumes, key=lambda v: v.name):
        ownership = ctx.ownership_for("volume", volume.name, volume.labels)
        base = {
            "kind": "volume",
            "name": volume.name,
            "bytes": volume.size_bytes,
            "task_id": ownership.task_id if ownership else "",
            "project_id": ownership.project_id if ownership else "",
            "metadata": {"contentKind": volume.content_kind, "anonymous": volume.anonymous},
        }
        if ownership is None:
            decisions.append(
                Decision(
                    **base,
                    outcome="kept",
                    reason="unowned volume (anonymous/unlabelled); never deleted automatically",
                )
            )
            continue
        if not ownership.verified and ctx.config.safety.require_verified_adoption:
            decisions.append(
                Decision(
                    **base,
                    outcome="kept",
                    reason="ownership is unverified; explicit operator adoption is required",
                )
            )
            continue
        if volume.in_use_by:
            decisions.append(
                Decision(
                    **base,
                    outcome="kept",
                    reason=f"volume is attached to {', '.join(volume.in_use_by)}",
                )
            )
            continue
        task_id = ownership.task_id
        if task_id and task_id in ctx.snapshot.active_thread_ids:
            decisions.append(Decision(**base, outcome="kept", reason="task/session is active"))
            continue
        if task_id and task_id not in ctx.snapshot.threads:
            decisions.append(
                Decision(
                    **base,
                    outcome="kept",
                    reason="task is unknown; a missing worktree alone does not make data disposable",
                )
            )
            continue
        if task_id and not ctx.task_retired(task_id):
            decisions.append(Decision(**base, outcome="kept", reason="task is not retired"))
            continue
        dirty = ctx.task_dirty_worktree(task_id) if task_id else None
        if dirty:
            decisions.append(Decision(**base, outcome="kept", reason=dirty))
            continue
        data_volume = _is_data_volume(volume, ownership)
        retention_days = (
            ctx.config.retention.data_volume_days if data_volume else ctx.config.retention.volume_days
        )
        age_seconds_value = _age(ownership.created_at or volume.created_at, now)
        if age_seconds_value is None:
            decisions.append(
                Decision(
                    **base,
                    outcome="kept",
                    reason="volume creation time is unknown; refusing to assume it is old",
                )
            )
            continue
        age_days = age_seconds_value / 86400
        if age_days < retention_days:
            decisions.append(
                Decision(
                    **base,
                    outcome="kept",
                    reason=f"{'data ' if data_volume else ''}volume is {age_days:.1f} days old; retention is {retention_days} days",
                )
            )
            continue
        if data_volume and not ctx.config.safety.allow_data_volume_removal:
            decisions.append(
                Decision(
                    **base,
                    outcome="kept",
                    reason="database/cache data volume requires safety.allow_data_volume_removal=true",
                )
            )
            continue
        decisions.append(
            Decision(
                **base,
                outcome="planned",
                reason=(
                    f"verified retired task; {'data ' if data_volume else ''}volume past retention, idle, and not attached"
                ),
                action="remove-volume",
            )
        )
    return decisions


def plan_images(ctx: CleanupContext, inventory: DockerInventory) -> list[Decision]:
    decisions: list[Decision] = []
    now = ctx.now
    for image in inventory.images:
        ownership = ctx.ownership_for("image", image.id, image.labels)
        label = f"{image.repository}:{image.tag}" if image.repository else image.id[:12]
        base = {
            "kind": "image",
            "name": label,
            "bytes": image.size_bytes,
            "task_id": ownership.task_id if ownership else "",
            "project_id": ownership.project_id if ownership else "",
            "metadata": {"id": image.id, "dangling": image.dangling},
        }
        if ownership is None:
            decisions.append(
                Decision(
                    **base,
                    outcome="kept",
                    reason="unowned image; images and base layers are never pruned globally",
                )
            )
            continue
        if not ownership.verified and ctx.config.safety.require_verified_adoption:
            decisions.append(Decision(**base, outcome="kept", reason="ownership is unverified"))
            continue
        if image.in_use_by:
            decisions.append(
                Decision(
                    **base,
                    outcome="kept",
                    reason=f"image is used by {', '.join(image.in_use_by)}",
                )
            )
            continue
        age_seconds_value = _age(ownership.created_at or image.created_at, now)
        if age_seconds_value is None:
            decisions.append(
                Decision(**base, outcome="kept", reason="image creation time is unknown")
            )
            continue
        age_days = age_seconds_value / 86400
        if age_days < ctx.config.retention.image_days:
            decisions.append(
                Decision(
                    **base,
                    outcome="kept",
                    reason=f"image is {age_days:.1f} days old; retention is {ctx.config.retention.image_days} days",
                )
            )
            continue
        if ownership.task_id and not ctx.task_retired(ownership.task_id):
            decisions.append(Decision(**base, outcome="kept", reason="task is not retired"))
            continue
        if ctx.level not in {"aggressive", "critical"}:
            decisions.append(
                Decision(
                    **base,
                    outcome="kept",
                    reason="image removal is only enabled at the aggressive threshold",
                )
            )
            continue
        decisions.append(
            Decision(
                **base,
                outcome="planned",
                reason="unused managed image past retention",
                action="remove-image",
            )
        )
    return decisions


def plan_build_cache(ctx: CleanupContext) -> list[Decision]:
    if not ctx.config.safety.build_cache_prune:
        return []
    if ctx.level not in {"routine", "aggressive", "critical"}:
        return []
    if ctx.level == "critical":
        until_hours = 6
        keep = min(ctx.config.retention.build_cache_keep_bytes, 128 * 1024 * 1024)
    elif ctx.level == "aggressive":
        until_hours = 24
        keep = min(ctx.config.retention.build_cache_keep_bytes, 256 * 1024 * 1024)
    else:
        until_hours = ctx.config.retention.build_cache_hours
        keep = ctx.config.retention.build_cache_keep_bytes
    return [
        Decision(
            "build-cache",
            "docker-builder",
            "planned",
            f"prune unused BuildKit cache older than {until_hours}h, keeping {human_bytes(keep)}",
            action=f"cmd:docker builder prune --force --filter until={until_hours}h --keep-storage={keep}",
        )
    ]
