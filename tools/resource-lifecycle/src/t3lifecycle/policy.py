from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime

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
    ownership_problem,
    resource_identity,
    utcnow,
)
from .registry import Registry
from .t3state import T3Snapshot, task_is_retired
from .worktrees import WorktreeAudit

DATA_ROLES = {"postgres", "postgresql", "redis", "mysql", "mariadb", "database", "db", "data"}
DATA_CONTENT_PREFIXES = ("postgres", "redis", "mysql", "leveldb")
# Docker states that are safe for removal without an extra stop. "paused",
# "restarting", and "removing" are not removable and are kept for the operator.
REMOVABLE_CONTAINER_STATES = {"created", "exited", "dead"}


@dataclass(slots=True)
class CleanupContext:
    config: Config
    snapshot: T3Snapshot
    registry: Registry
    worktrees: WorktreeAudit
    level: str = "routine"
    now: datetime = field(default_factory=utcnow)

    @property
    def state_verified(self) -> bool:
        return self.snapshot.verified

    def thread(self, task_id: str) -> Thread | None:
        return self.snapshot.threads.get(task_id)

    def task_retired(self, task_id: str) -> bool:
        return task_is_retired(
            self.snapshot,
            task_id,
            now=self.now,
            recent_hours=self.config.retention.recent_protection_hours,
        )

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
        return resolve_ownership(self.config, self.registry, kind, name, labels)


def resolve_ownership(
    config: Config,
    registry: Registry,
    kind: str,
    name: str,
    labels: LabelSet,
) -> Ownership | None:
    """Registry adoption is authoritative, then explicit T3 labels.

    A compose project name is not ownership evidence: projects are user-named and
    can coincidentally start with "t3-".
    """
    if registry.load_failed:
        # The registry may contain a corrupt denial for this exact resource.
        # Falling back to labels here would let a malformed record authorise
        # cleanup, so no ownership is reported at all.
        return None
    entry = registry.get(kind, name)
    if entry is not None:
        # A registry record is authoritative even when malformed: do not let
        # labels silently replace a broken adoption record.
        return entry
    labeled = Ownership.from_labels(labels, config.labels.prefix)
    if labeled.managed:
        return labeled
    return None


def _age(created: datetime | None, now: datetime) -> float | None:
    """Age in seconds, or None when the creation time is unknown.

    Unknown age must never make a resource look old enough to delete.
    """
    if created is None:
        return None
    return age_seconds(created, now)


def _ownership_metadata(ownership: Ownership) -> dict[str, str]:
    return {
        "managed": str(ownership.managed).lower(),
        "owner": ownership.owner,
        "taskId": ownership.task_id,
        "resourceType": ownership.resource_type,
        "lifecycle": ownership.lifecycle,
        "source": ownership.source,
        "identity": ownership.identity,
    }


def _identity_metadata(identity: str, created_at: datetime | None, **extra: object) -> dict:
    return {"identity": identity, "createdAt": iso(created_at), **extra}


def _validate(
    ctx: CleanupContext,
    kind: str,
    ownership: Ownership | None,
    identity: str,
    base: dict,
) -> Decision | None:
    """Return a kept decision when ownership or T3 state cannot be trusted."""
    if ownership is None:
        return Decision(
            **base,
            outcome="kept",
            reason=f"unowned {kind} (no T3 ownership metadata); never deleted automatically",
        )
    if not ownership.verified and ctx.config.safety.require_verified_adoption:
        return Decision(
            **base,
            outcome="kept",
            reason="ownership is unverified; explicit operator adoption is required",
        )
    if not ctx.state_verified:
        return Decision(
            **base,
            outcome="kept",
            reason=(
                "T3 state is missing, unavailable, or incomplete; "
                "task retirement cannot be verified"
            ),
        )
    problem = ownership_problem(
        ownership,
        kind=kind,
        owner=ctx.config.labels.owner,
        identity=identity,
    )
    if problem:
        return Decision(**base, outcome="kept", reason=problem)
    if ownership.task_id not in ctx.snapshot.threads:
        return Decision(
            **base,
            outcome="kept",
            reason="task identity does not exist in T3 state; refusing to guess",
        )
    thread = ctx.thread(ownership.task_id)
    if thread is not None and thread.live_activity:
        return Decision(**base, outcome="kept", reason="task/session has live activity")
    if ownership.task_id in ctx.snapshot.active_thread_ids:
        return Decision(**base, outcome="kept", reason="task/session is active")
    return None


def plan_containers(ctx: CleanupContext, inventory: DockerInventory) -> list[Decision]:
    decisions: list[Decision] = []
    now = ctx.now
    for container in inventory.containers:
        ownership = ctx.ownership_for("container", container.name, container.labels)
        identity = resource_identity(
            "container",
            container.name,
            docker_id=container.id,
            created_at=container.created_at,
        )
        base = {
            "kind": "container",
            "name": container.name,
            "bytes": container.size_bytes,
            "task_id": ownership.task_id if ownership else "",
            "project_id": ownership.project_id if ownership else "",
            "metadata": _identity_metadata(
                identity,
                container.created_at,
                dockerId=container.id,
                ownership=_ownership_metadata(ownership) if ownership else {},
            ),
        }
        blocked = _validate(ctx, "container", ownership, identity, base)
        if blocked is not None:
            decisions.append(blocked)
            continue
        assert ownership is not None
        task_id = ownership.task_id
        if container.state == "running":
            if not (
                ctx.config.safety.stop_retired_running_containers
                and ctx.task_retired(task_id)
            ):
                decisions.append(
                    Decision(
                        **base,
                        outcome="kept",
                        reason="container is running; cleanup only removes stopped managed containers",
                    )
                )
                continue
            dirty = ctx.task_dirty_worktree(task_id)
            if dirty:
                decisions.append(Decision(**base, outcome="kept", reason=dirty))
                continue
            running_age = _age(container.created_at, now)
            if running_age is None:
                decisions.append(
                    Decision(
                        **base,
                        outcome="kept",
                        reason="running container creation time is unknown; refusing to stop it",
                    )
                )
                continue
            if running_age / 3600 < ctx.config.retention.stopped_container_hours:
                decisions.append(
                    Decision(
                        **base,
                        outcome="kept",
                        reason=(
                            f"running container is {running_age / 3600:.1f}h old; retention is "
                            f"{ctx.config.retention.stopped_container_hours}h"
                        ),
                    )
                )
                continue
            decisions.append(
                Decision(
                    **base,
                    outcome="planned",
                    reason="running container belongs to a verified retired task; configured to stop and remove",
                    action="stop-remove-container",
                )
            )
            continue
        if container.state not in REMOVABLE_CONTAINER_STATES:
            decisions.append(
                Decision(
                    **base,
                    outcome="kept",
                    reason=(
                        f"container state {container.state or 'unknown'!r} is not a stopped "
                        "state that can be removed automatically"
                    ),
                )
            )
            continue
        age_seconds_value = _age(container.created_at, now)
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
        if not ctx.task_retired(task_id):
            decisions.append(Decision(**base, outcome="kept", reason="task is not retired"))
            continue
        dirty = ctx.task_dirty_worktree(task_id)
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
        identity = resource_identity(
            "network", network.name, docker_id=network.id, created_at=network.created_at
        )
        base = {
            "kind": "network",
            "name": network.name,
            "task_id": ownership.task_id if ownership else "",
            "project_id": ownership.project_id if ownership else "",
            "metadata": _identity_metadata(
                identity,
                network.created_at,
                dockerId=network.id,
                ownership=_ownership_metadata(ownership) if ownership else {},
            ),
        }
        blocked = _validate(ctx, "network", ownership, identity, base)
        if blocked is not None:
            decisions.append(blocked)
            continue
        assert ownership is not None
        if network.containers:
            decisions.append(
                Decision(
                    **base,
                    outcome="kept",
                    reason=f"network still has {len(network.containers)} attached container(s)",
                )
            )
            continue
        age_seconds_value = _age(network.created_at, now)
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
        if not ctx.task_retired(ownership.task_id):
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


def is_data_volume(volume: DockerVolume, ownership: Ownership) -> bool:
    if ownership.role.lower() in DATA_ROLES:
        return True
    # Unknown content is treated as data. An adopted volume with no role and no
    # recognizable payload must not fall back to the shorter ordinary retention
    # and skip the explicit data-volume opt-in.
    if not volume.content_kind or volume.content_kind == "unknown":
        return True
    return volume.content_kind.startswith(DATA_CONTENT_PREFIXES)


def plan_volumes(ctx: CleanupContext, inventory: DockerInventory) -> list[Decision]:
    decisions: list[Decision] = []
    now = ctx.now
    for volume in sorted(inventory.volumes, key=lambda v: v.name):
        ownership = ctx.ownership_for("volume", volume.name, volume.labels)
        identity = resource_identity(
            "volume", volume.name, docker_id=volume.instance_id, created_at=volume.created_at
        )
        base = {
            "kind": "volume",
            "name": volume.name,
            "bytes": volume.size_bytes,
            "task_id": ownership.task_id if ownership else "",
            "project_id": ownership.project_id if ownership else "",
            "metadata": _identity_metadata(
                identity,
                volume.created_at,
                contentKind=volume.content_kind,
                anonymous=volume.anonymous,
                role=ownership.role if ownership else "",
                ownership=_ownership_metadata(ownership) if ownership else {},
            ),
        }
        blocked = _validate(ctx, "volume", ownership, identity, base)
        if blocked is not None:
            decisions.append(blocked)
            continue
        assert ownership is not None
        if not volume.instance_id:
            decisions.append(
                Decision(
                    **base,
                    outcome="kept",
                    reason=(
                        "stable volume identity (backing store marker) is unavailable; "
                        "refusing to assume a same-name volume is the adopted instance"
                    ),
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
        data_volume = is_data_volume(volume, ownership)
        retention_days = (
            ctx.config.retention.data_volume_days if data_volume else ctx.config.retention.volume_days
        )
        age_seconds_value = _age(volume.created_at, now)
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
        if not ctx.task_retired(ownership.task_id):
            decisions.append(Decision(**base, outcome="kept", reason="task is not retired"))
            continue
        dirty = ctx.task_dirty_worktree(ownership.task_id)
        if dirty:
            decisions.append(Decision(**base, outcome="kept", reason=dirty))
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
        identity = resource_identity(
            "image", image.id, docker_id=image.id, created_at=image.created_at
        )
        base = {
            "kind": "image",
            "name": label,
            "bytes": image.size_bytes,
            "task_id": ownership.task_id if ownership else "",
            "project_id": ownership.project_id if ownership else "",
            "metadata": _identity_metadata(
                identity,
                image.created_at,
                id=image.id,
                dangling=image.dangling,
                ownership=_ownership_metadata(ownership) if ownership else {},
            ),
        }
        blocked = _validate(ctx, "image", ownership, identity, base)
        if blocked is not None:
            decisions.append(blocked)
            continue
        assert ownership is not None
        if image.in_use_by:
            decisions.append(
                Decision(
                    **base,
                    outcome="kept",
                    reason=f"image is used by {', '.join(image.in_use_by)}",
                )
            )
            continue
        age_seconds_value = _age(image.created_at, now)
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
        if not ctx.task_retired(ownership.task_id):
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
    # BuildKit pruning is host-wide rather than ownership-scoped, so it stays
    # behind the same fail-closed T3 state gate as every other destructive action.
    if not ctx.state_verified:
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
