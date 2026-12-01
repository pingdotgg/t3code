from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Any

from .config import Config
from .model import (
    VALID_LIFECYCLES,
    VALID_RESOURCE_KINDS,
    Ownership,
    resource_identity,
    utcnow,
)
from .policy import DATA_ROLES
from .registry import Registry
from .t3state import T3Snapshot, task_is_retired


class AdoptionError(RuntimeError):
    pass


@dataclass(slots=True)
class AdoptionTarget:
    kind: str
    name: str
    identity: str
    created_at: datetime | None


def find_target(inventory: Any, kind: str, name: str) -> AdoptionTarget:
    if kind not in VALID_RESOURCE_KINDS:
        raise AdoptionError(f"unsupported resource kind {kind!r}")
    if kind == "container":
        resource = next(
            (c for c in inventory.containers if c.name == name or c.id == name), None
        )
        if resource is None:
            raise AdoptionError(f"container {name!r} not found")
        return AdoptionTarget(
            kind,
            resource.name,
            resource_identity(
                "container",
                resource.name,
                docker_id=resource.id,
                created_at=resource.created_at,
            ),
            resource.created_at,
        )
    if kind == "volume":
        resource = next((v for v in inventory.volumes if v.name == name), None)
        if resource is None:
            raise AdoptionError(f"volume {name!r} not found")
        if not resource.instance_id:
            raise AdoptionError(
                f"volume {name!r} has no stable backing-store identity; refusing to adopt "
                "it for automatic deletion"
            )
        return AdoptionTarget(
            kind,
            resource.name,
            resource_identity(
                "volume",
                resource.name,
                docker_id=resource.instance_id,
                created_at=resource.created_at,
            ),
            resource.created_at,
        )
    if kind == "network":
        resource = next(
            (n for n in inventory.networks if n.name == name or n.id == name), None
        )
        if resource is None:
            raise AdoptionError(f"network {name!r} not found")
        return AdoptionTarget(
            kind,
            resource.name,
            resource_identity(
                "network",
                resource.name,
                docker_id=resource.id,
                created_at=resource.created_at,
            ),
            resource.created_at,
        )
    def matches_image(image: Any) -> bool:
        if image.id == name:
            return True
        tags = set(getattr(image, "repo_tags", ()) or ())
        if image.repository and image.tag:
            tags.add(f"{image.repository}:{image.tag}")
        return name in tags

    resource = next((i for i in inventory.images if matches_image(i)), None)
    if resource is None:
        raise AdoptionError(f"image {name!r} not found")
    return AdoptionTarget(
        kind,
        resource.id,
        resource_identity(
            "image",
            resource.id,
            docker_id=resource.id,
            created_at=resource.created_at,
        ),
        resource.created_at,
    )


def build_adoption(
    config: Config,
    snapshot: T3Snapshot,
    target: AdoptionTarget,
    *,
    task_id: str,
    lifecycle: str,
    role: str = "",
    project_id: str = "",
    worktree_id: str = "",
    session_id: str = "",
) -> Ownership:
    if not snapshot.verified:
        raise AdoptionError(
            "T3 state is missing, unavailable, or incomplete; refusing to register ownership"
        )
    if not task_id:
        raise AdoptionError("adoption requires a non-empty --task-id")
    if task_id not in snapshot.threads:
        raise AdoptionError(f"task {task_id!r} does not exist in T3 state")
    if lifecycle not in VALID_LIFECYCLES:
        raise AdoptionError(f"lifecycle must be one of {sorted(VALID_LIFECYCLES)}")
    if target.kind == "volume" and role and role.lower() not in DATA_ROLES:
        raise AdoptionError(
            f"volume role {role!r} is not a known data role ({', '.join(sorted(DATA_ROLES))})"
        )
    if not target.identity:
        raise AdoptionError("resource identity could not be established")
    if lifecycle == "retired" and not task_is_retired(
        snapshot,
        task_id,
        now=utcnow(),
        recent_hours=config.retention.recent_protection_hours,
    ):
        raise AdoptionError(
            "task is still active or has live activity; it cannot be adopted as retired"
        )
    return Ownership(
        managed=True,
        owner=config.labels.owner,
        project_id=project_id,
        worktree_id=worktree_id,
        task_id=task_id,
        session_id=session_id,
        resource_type=target.kind,
        role=role,
        created_at=target.created_at,
        lifecycle=lifecycle,
        source="adoption",
        verified=True,
        identity=target.identity,
    )


def register_adoption(
    registry: Registry,
    target: AdoptionTarget,
    ownership: Ownership,
    *,
    replace: bool = False,
) -> None:
    existing = registry.get(target.kind, target.name)
    if existing is not None and not replace:
        raise AdoptionError(
            f"{target.kind} {target.name!r} already has an ownership record; "
            "use --replace to overwrite it explicitly"
        )
    if existing is not None and replace and existing.identity != ownership.identity:
        raise AdoptionError(
            "resource identity differs from the existing record; release the old record first"
        )
    registry.put(target.kind, target.name, ownership)
