from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable, Literal

ResourceKind = Literal["container", "volume", "network", "image", "build-cache"]
TaskState = Literal["active", "retired", "unknown"]
OwnershipKind = Literal["container", "volume", "network", "image"]

VALID_RESOURCE_KINDS = {"container", "volume", "network", "image"}
VALID_LIFECYCLES = {"active", "retired"}


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def parse_timestamp(value: Any) -> datetime | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    text = str(value).strip()
    if text in {"", "0001-01-01T00:00:00Z"}:
        return None
    # Docker sometimes emits 9-digit fractional seconds; Python accepts 6.
    text = re.sub(r"(\.\d{6})\d+", r"\1", text)
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        # `docker ps` human ages are not timestamps; caller should use inspect.
        return None
    # Offset-free strings must not reach UTC age arithmetic as naive datetimes.
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def iso(value: datetime | None) -> str | None:
    return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z") if value else None


def age_seconds(created: datetime | None, now: datetime) -> float:
    if created is None:
        return float("inf")
    return max(0.0, (now - created).total_seconds())


def slug(value: str, limit: int = 32) -> str:
    cleaned = re.sub(r"[^a-z0-9]+", "-", value.lower()).strip("-")
    return (cleaned or "unnamed")[:limit].strip("-")


def stable_hash(*parts: str, length: int = 10) -> str:
    digest = hashlib.sha256("\0".join(parts).encode("utf-8")).hexdigest()
    return digest[:length]


@dataclass(slots=True)
class LabelSet:
    values: dict[str, str] = field(default_factory=dict)

    @classmethod
    def parse(cls, raw: Any) -> LabelSet:
        if not raw:
            return cls()
        if isinstance(raw, dict):
            return cls({str(k): str(v) for k, v in raw.items()})
        out: dict[str, str] = {}
        for item in str(raw).split(","):
            if "=" in item:
                key, value = item.split("=", 1)
                if key:
                    out[key] = value
        return cls(out)

    def get(self, key: str, default: str | None = None) -> str | None:
        return self.values.get(key, default)

    def merged(self, other: LabelSet) -> LabelSet:
        return LabelSet({**self.values, **other.values})


@dataclass(slots=True)
class Ownership:
    managed: bool = False
    owner: str = ""
    project_id: str = ""
    worktree_id: str = ""
    task_id: str = ""
    session_id: str = ""
    resource_type: str = ""
    role: str = ""
    created_at: datetime | None = None
    lifecycle: str = "active"
    schema: int = 1
    source: str = "labels"
    verified: bool = False
    identity: str = ""

    @classmethod
    def from_labels(cls, labels: LabelSet, prefix: str = "io.t3code") -> Ownership:
        def get(name: str) -> str:
            return labels.get(f"{prefix}.{name}", "") or ""

        return cls(
            managed=get("managed").lower() == "true",
            owner=get("owner") or get("managed-by"),
            project_id=get("project"),
            worktree_id=get("worktree"),
            task_id=get("task"),
            session_id=get("session"),
            resource_type=get("resource"),
            role=get("role"),
            created_at=parse_timestamp(get("created-at")),
            # Missing lifecycle is not assumed active: it is invalid metadata and the
            # resource stays ineligible until labelled or adopted correctly.
            lifecycle=get("state"),
            schema=_schema_version(get("schema")),
            source="labels",
            verified=True,
        )

    def labels(self, prefix: str = "io.t3code") -> dict[str, str]:
        values = {
            "managed": "true" if self.managed else "false",
            "owner": self.owner,
            "schema": str(self.schema),
            "resource": self.resource_type,
            "state": self.lifecycle,
        }
        if self.project_id:
            values["project"] = self.project_id
        if self.worktree_id:
            values["worktree"] = self.worktree_id
        if self.task_id:
            values["task"] = self.task_id
        if self.session_id:
            values["session"] = self.session_id
        if self.role:
            values["role"] = self.role
        if self.created_at:
            values["created-at"] = iso(self.created_at) or ""
        return {f"{prefix}.{k}": v for k, v in values.items() if v != ""}

    def to_dict(self) -> dict[str, Any]:
        return {
            "managed": self.managed,
            "owner": self.owner,
            "projectId": self.project_id,
            "worktreeId": self.worktree_id,
            "taskId": self.task_id,
            "sessionId": self.session_id,
            "resourceType": self.resource_type,
            "role": self.role,
            "createdAt": iso(self.created_at),
            "lifecycle": self.lifecycle,
            "schema": self.schema,
            "source": self.source,
            "verified": self.verified,
            "identity": self.identity,
        }

    @classmethod
    def from_dict(cls, raw: dict[str, Any], prefix: str = "io.t3code") -> Ownership:
        if not isinstance(raw, dict):
            raise ValueError("ownership record must be a JSON object")

        def text(key: str, default: str = "") -> str:
            value = raw.get(key)
            if value is None:
                return default
            if not isinstance(value, str):
                raise ValueError(f"ownership field {key!r} must be a string")
            return value

        def boolean(key: str, default: bool = False) -> bool:
            value = raw.get(key)
            if value is None:
                return default
            if not isinstance(value, bool):
                raise ValueError(f"ownership field {key!r} must be a JSON boolean")
            return value

        schema = raw.get("schema")
        if schema is None:
            schema = 1
        if isinstance(schema, bool) or not isinstance(schema, int):
            raise ValueError("ownership field 'schema' must be an integer")
        created_raw = raw.get("createdAt")
        if created_raw is not None and not isinstance(created_raw, str):
            raise ValueError("ownership field 'createdAt' must be a string or null")
        created_at = parse_timestamp(created_raw)
        if created_raw and created_at is None:
            raise ValueError("ownership field 'createdAt' is not a valid timestamp")

        return cls(
            managed=boolean("managed"),
            owner=text("owner"),
            project_id=text("projectId"),
            worktree_id=text("worktreeId"),
            task_id=text("taskId"),
            session_id=text("sessionId"),
            resource_type=text("resourceType"),
            role=text("role"),
            created_at=created_at,
            lifecycle=text("lifecycle"),
            schema=schema,
            source=text("source", "registry"),
            verified=boolean("verified"),
            identity=text("identity"),
        )


def resource_identity(
    kind: str,
    name: str,
    *,
    docker_id: str = "",
    created_at: datetime | None = None,
) -> str:
    """Stable fingerprint that changes when a resource is recreated.

    Docker names are reusable. Containers, networks, and images have immutable IDs;
    volumes do not, so callers must pass a per-instance marker (the backing store
    device/inode) as ``docker_id``. Without that marker no volume identity exists.
    """
    raw = "\0".join((kind, name, docker_id, iso(created_at) or ""))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def ownership_problem(
    ownership: Ownership,
    *,
    kind: str,
    owner: str,
    identity: str,
    require_retired: bool = True,
) -> str | None:
    """Return why an ownership record is invalid or not cleanup-eligible."""
    if not ownership.managed:
        return "ownership record is not marked managed"
    if not ownership.owner:
        return "ownership record is missing the owner"
    if ownership.owner != owner:
        return f"ownership owner {ownership.owner!r} does not match expected owner {owner!r}"
    if ownership.resource_type != kind:
        return (
            f"ownership resource type {ownership.resource_type!r} does not match "
            f"actual resource type {kind!r}"
        )
    if not ownership.task_id:
        return "ownership record is missing a task identity"
    if ownership.lifecycle not in VALID_LIFECYCLES:
        return (
            f"ownership lifecycle {ownership.lifecycle!r} is invalid; "
            "expected 'active' or 'retired'"
        )
    if ownership.source in {"registry", "adoption"}:
        if not ownership.identity:
            return "adoption record is missing a resource identity fingerprint"
        if ownership.identity != identity:
            return "resource identity no longer matches the adoption record; it was replaced"
    if require_retired and ownership.lifecycle != "retired":
        return "resource lifecycle is active; mark it retired before cleanup can consider it"
    return None


@dataclass(slots=True)
class Project:
    id: str
    title: str
    workspace_root: str
    deleted: bool = False


@dataclass(slots=True)
class Thread:
    id: str
    project_id: str
    title: str
    worktree_path: str | None
    branch: str | None
    created_at: datetime | None
    updated_at: datetime | None
    settled_at: datetime | None
    archived: bool
    deleted: bool
    latest_run_status: str | None = None
    session_cwds: tuple[str, ...] = ()
    pending_request: bool = False
    session_running: bool = False

    @property
    def retired(self) -> bool:
        return self.deleted or self.archived

    @property
    def live_activity(self) -> bool:
        """Live work protects resources even when the thread is archived/deleted."""
        return bool(
            self.active_run
            or self.pending_request
            or self.session_cwds
            or self.session_running
        )

    @property
    def active_run(self) -> bool:
        return (self.latest_run_status or "") in {
            "queued",
            "preparing",
            "starting",
            "running",
            "waiting",
            "preparing_workspace",
        }


@dataclass(slots=True)
class WorktreeState:
    path: str
    exists: bool
    is_git_worktree: bool
    dirty: bool
    dirty_reason: str
    thread_ids: tuple[str, ...]
    active_thread_ids: tuple[str, ...]
    referenced: bool
    mtime: datetime | None
    size_bytes: int | None = None

    @property
    def protected(self) -> bool:
        return bool(self.active_thread_ids) or self.dirty


@dataclass(slots=True)
class DockerContainer:
    id: str
    name: str
    image: str
    state: str
    status: str
    created_at: datetime | None
    labels: LabelSet
    mounts: list[dict[str, Any]] = field(default_factory=list)
    size_bytes: int = 0
    # Immutable image ID resolved by Docker; the configured image reference is
    # a mutable tag and cannot prove which image the container actually runs.
    image_id: str = ""


@dataclass(slots=True)
class DockerVolume:
    name: str
    driver: str
    labels: LabelSet
    created_at: datetime | None
    mountpoint: str
    in_use_by: tuple[str, ...] = ()
    size_bytes: int = 0
    content_kind: str = "unknown"
    anonymous: bool = False
    # Per-instance marker for the backing store. Docker volumes have no immutable
    # ID; without this, a same-name replacement cannot be distinguished.
    instance_id: str = ""


@dataclass(slots=True)
class DockerNetwork:
    id: str
    name: str
    driver: str
    labels: LabelSet
    created_at: datetime | None
    containers: tuple[str, ...] = ()


@dataclass(slots=True)
class DockerImage:
    id: str
    repository: str
    tag: str
    labels: LabelSet
    created_at: datetime | None
    size_bytes: int
    in_use_by: tuple[str, ...] = ()
    dangling: bool = False
    repo_tags: tuple[str, ...] = ()


@dataclass(slots=True)
class DockerInventory:
    containers: list[DockerContainer] = field(default_factory=list)
    volumes: list[DockerVolume] = field(default_factory=list)
    networks: list[DockerNetwork] = field(default_factory=list)
    images: list[DockerImage] = field(default_factory=list)
    usage: dict[str, Any] = field(default_factory=dict)
    errors: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


@dataclass(slots=True)
class CacheUsage:
    name: str
    path: str
    bytes: int
    exists: bool
    detail: str = ""


DecisionOutcome = Literal["planned", "removed", "skipped", "failed", "kept"]


@dataclass(slots=True)
class Decision:
    kind: str
    name: str
    outcome: DecisionOutcome
    reason: str
    bytes: int = 0
    task_id: str = ""
    project_id: str = ""
    action: str = ""
    error: str = ""
    metadata: dict[str, Any] = field(default_factory=dict)

    def to_entry(self) -> dict[str, Any]:
        return {
            "kind": self.kind,
            "name": self.name,
            "outcome": self.outcome,
            "reason": self.reason,
            "bytes": self.bytes,
            "taskId": self.task_id or None,
            "projectId": self.project_id or None,
            "action": self.action or None,
            "error": self.error or None,
            **({"metadata": self.metadata} if self.metadata else {}),
        }


@dataclass(slots=True)
class StorageSnapshot:
    mount: str
    total_bytes: int
    used_bytes: int
    available_bytes: int
    used_percent: float
    available: bool = True
    error: str = ""

    @classmethod
    def from_statvfs(cls, mount: str, *, fd: int | None = None) -> StorageSnapshot:
        import os

        try:
            st = os.fstatvfs(fd) if fd is not None else os.statvfs(mount)
        except OSError as exc:
            return cls(
                mount=mount,
                total_bytes=0,
                used_bytes=0,
                available_bytes=0,
                used_percent=0.0,
                available=False,
                error=str(exc),
            )
        total = st.f_blocks * st.f_frsize
        if total <= 0:
            return cls(mount, 0, 0, 0, 0.0, available=False, error="filesystem capacity is unavailable")
        available = st.f_bavail * st.f_frsize
        free = st.f_bfree * st.f_frsize
        used = max(0, total - free)
        percent = (used / total * 100.0) if total else 0.0
        return cls(
            mount=mount,
            total_bytes=total,
            used_bytes=used,
            available_bytes=available,
            used_percent=round(percent, 2),
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "mount": self.mount,
            "totalBytes": self.total_bytes,
            "usedBytes": self.used_bytes,
            "availableBytes": self.available_bytes,
            "usedPercent": self.used_percent,
            "available": self.available,
            "error": self.error or None,
        }


@dataclass(slots=True)
class Report:
    schema: int
    mode: str
    dry_run: bool
    started_at: datetime
    finished_at: datetime
    storage_before: StorageSnapshot | None
    storage_after: StorageSnapshot | None
    decisions: list[Decision] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    threshold: dict[str, Any] = field(default_factory=dict)
    inventory: dict[str, Any] = field(default_factory=dict)
    reclaimed_bytes: int = 0
    notes: list[str] = field(default_factory=list)

    def add(self, decision: Decision) -> None:
        self.decisions.append(decision)

    @property
    def counts(self) -> dict[str, int]:
        out = {"planned": 0, "removed": 0, "skipped": 0, "failed": 0, "kept": 0}
        for decision in self.decisions:
            out[decision.outcome] = out.get(decision.outcome, 0) + 1
        return out

    def recompute_reclaimed(self) -> None:
        self.reclaimed_bytes = sum(
            decision.bytes for decision in self.decisions if decision.outcome == "removed"
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema": self.schema,
            "mode": self.mode,
            "dryRun": self.dry_run,
            "startedAt": iso(self.started_at),
            "finishedAt": iso(self.finished_at),
            "durationSeconds": round((self.finished_at - self.started_at).total_seconds(), 3),
            "threshold": self.threshold,
            "storageBefore": self.storage_before.to_dict() if self.storage_before else None,
            "storageAfter": self.storage_after.to_dict() if self.storage_after else None,
            "reclaimedBytes": self.reclaimed_bytes,
            "reclaimed": human_bytes(self.reclaimed_bytes),
            "counts": self.counts,
            "entries": [d.to_entry() for d in self.decisions],
            "errors": self.errors,
            "warnings": self.warnings,
            "inventory": self.inventory,
            "notes": self.notes,
        }

    def to_json(self) -> str:
        return json.dumps(self.to_dict(), indent=2, sort_keys=False)


def human_bytes(value: int | float | None) -> str:
    if value is None:
        return "unknown"
    value = float(value)
    for unit in ("B", "KiB", "MiB", "GiB", "TiB"):
        if abs(value) < 1024.0 or unit == "TiB":
            return f"{value:.1f} {unit}" if unit != "B" else f"{int(value)} B"
        value /= 1024.0
    return f"{value:.1f} TiB"


def _schema_version(raw: str | None) -> int:
    try:
        return int(raw or 1)
    except (TypeError, ValueError):
        return 1


def label_task_id(labels: LabelSet, prefix: str = "io.t3code") -> str:
    return labels.get(f"{prefix}.task", "") or ""


def compose_project(labels: LabelSet) -> str:
    return labels.get("com.docker.compose.project", "") or ""


def is_t3_compose_project(labels: LabelSet, prefix: str = "io.t3code") -> bool:
    project = compose_project(labels)
    return project.startswith("t3-") or labels.get(f"{prefix}.managed", "").lower() == "true"


def join_nonempty(parts: Iterable[str], sep: str = "-") -> str:
    return sep.join(part for part in parts if part)
