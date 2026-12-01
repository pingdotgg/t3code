from __future__ import annotations

import json
import os
import shutil
import stat
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Sequence

from .model import (
    DockerContainer,
    DockerImage,
    DockerInventory,
    DockerNetwork,
    DockerVolume,
    LabelSet,
    parse_timestamp,
)


@dataclass(slots=True)
class CommandResult:
    args: list[str]
    returncode: int
    stdout: str
    stderr: str
    timed_out: bool = False

    @property
    def ok(self) -> bool:
        return self.returncode == 0 and not self.timed_out


class CommandRunner:
    def __init__(self, timeout: float = 60.0) -> None:
        self.timeout = timeout
        self.commands: list[list[str]] = []

    def run(self, args: Sequence[str], timeout: float | None = None, check: bool = False) -> CommandResult:
        argv = [str(a) for a in args]
        self.commands.append(argv)
        try:
            proc = subprocess.run(
                argv,
                capture_output=True,
                text=True,
                timeout=timeout if timeout is not None else self.timeout,
                check=False,
            )
            result = CommandResult(argv, proc.returncode, proc.stdout, proc.stderr)
        except FileNotFoundError as exc:
            result = CommandResult(argv, 127, "", str(exc))
        except subprocess.TimeoutExpired as exc:
            result = CommandResult(
                argv,
                124,
                exc.stdout.decode() if isinstance(exc.stdout, bytes) else (exc.stdout or ""),
                exc.stderr.decode() if isinstance(exc.stderr, bytes) else (exc.stderr or ""),
                timed_out=True,
            )
        if check and not result.ok:
            raise DockerError(f"{' '.join(argv)} failed: {result.stderr.strip()}")
        return result


class DockerError(RuntimeError):
    pass


def _json_lines(text: str) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            value = json.loads(line)
        except ValueError:
            continue
        if isinstance(value, dict):
            out.append(value)
    return out


def _parse_json(text: str) -> Any:
    try:
        return json.loads(text) if text.strip() else None
    except ValueError:
        return None


def _int_value(value: Any) -> int | None:
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return None


def _inspect_matches(requested: str, resource: dict[str, Any], *, exact_names: bool = False) -> bool:
    """Match a requested Docker ID/name against an inspect response.

    `docker network ls -q` returns a short ID while inspect returns the full ID,
    so allow a prefix match once the requested value is ID-length. Volume names
    are not IDs: a prefix must never match a different volume.
    """
    for field in ("Id", "Name"):
        candidate = resource.get(field)
        if not isinstance(candidate, str) or not candidate:
            continue
        if candidate == requested:
            return True
        if exact_names:
            continue
        if len(requested) >= 12 and candidate.startswith(requested):
            return True
        if len(candidate) >= 12 and requested.startswith(candidate):
            return True
    return False


def dir_size(path: Path) -> int:
    if not path.exists():
        return 0
    total = 0
    stack = [path]
    while stack:
        current = stack.pop()
        try:
            with os.scandir(current) as entries:
                for entry in entries:
                    try:
                        if entry.is_symlink():
                            continue
                        if entry.is_dir(follow_symlinks=False):
                            stack.append(Path(entry.path))
                        elif entry.is_file(follow_symlinks=False):
                            total += entry.stat(follow_symlinks=False).st_size
                    except OSError:
                        continue
        except OSError:
            continue
    return total


def classify_volume(mountpoint: str) -> str:
    root = Path(mountpoint)
    try:
        if (root / "PG_VERSION").exists():
            version = _read_bounded_regular(root / "PG_VERSION")
            if version is None:
                return "unknown"
            return f"postgres:{version}" if version else "postgres"
        if (root / "dump.rdb").exists() or (root / "appendonly.aof").exists():
            return "redis"
        if (root / "base").is_dir() and (root / "pg_wal").is_dir():
            return "postgres"
        if (root / "ibdata1").exists():
            return "mysql"
        if (root / "CURRENT").exists() and (root / "MANIFEST-000001").exists():
            return "leveldb"
    except OSError:
        pass
    return "unknown"


def _read_bounded_regular(path: Path, limit: int = 64) -> str | None:
    """Read a small regular file without blocking on a FIFO or following links."""
    try:
        mode = os.lstat(path).st_mode
    except OSError:
        return None
    if not stat.S_ISREG(mode):
        return None
    try:
        with path.open("rb") as handle:
            return handle.read(limit).decode("utf-8", "ignore").strip()
    except OSError:
        return None


def volume_instance_id(mountpoint: str) -> str:
    """Return a per-instance marker for a Docker volume's backing store.

    Docker volumes have no immutable ID. The `_data` directory's device/inode
    pair changes when a same-name volume is recreated, unlike Docker 24's
    second-precision `CreatedAt`. An unavailable marker means no identity.
    """
    if not mountpoint:
        return ""
    try:
        st = os.lstat(mountpoint)
    except OSError:
        return ""
    if not stat.S_ISDIR(st.st_mode):
        return ""
    return f"{st.st_dev}:{st.st_ino}"


class DockerClient:
    def __init__(self, runner: CommandRunner | None = None) -> None:
        self.runner = runner or CommandRunner()
        self.warnings: list[str] = []

    def available(self) -> bool:
        result = self.runner.run(["docker", "version", "--format", "{{.Server.Version}}"])
        return result.ok

    def _inspect(
        self, kind: str, ids: list[str], *, exact_names: bool = False
    ) -> list[dict[str, Any]]:
        if not ids:
            return []
        result = self.runner.run(["docker", kind, "inspect", *ids])
        if not result.ok:
            self.warnings.append(
                f"docker {kind} inspect failed: "
                f"{result.stderr.strip() or result.stdout.strip()}"
            )
            return []
        value = _parse_json(result.stdout)
        if not isinstance(value, list) or any(
            not isinstance(item, dict) for item in value
        ):
            self.warnings.append(
                f"docker {kind} inspect returned malformed JSON; inventory is incomplete"
            )
            return []
        if len(value) != len(ids):
            self.warnings.append(
                f"docker {kind} inspect returned {len(value)} of {len(ids)} "
                "requested resources; inventory is incomplete"
            )
        missing: list[str] = []
        ambiguous: list[str] = []
        for requested in ids:
            matches = [
                item
                for item in value
                if _inspect_matches(requested, item, exact_names=exact_names)
            ]
            if not matches:
                missing.append(requested)
            elif len({id(item) for item in matches}) > 1:
                ambiguous.append(requested)
        if missing:
            preview = ", ".join(missing[:5])
            suffix = "" if len(missing) <= 5 else f" (+{len(missing) - 5} more)"
            self.warnings.append(
                f"docker {kind} inspect could not verify {len(missing)} requested "
                f"resource(s): {preview}{suffix}"
            )
        if ambiguous:
            preview = ", ".join(ambiguous[:5])
            suffix = "" if len(ambiguous) <= 5 else f" (+{len(ambiguous) - 5} more)"
            self.warnings.append(
                f"docker {kind} inspect returned ambiguous records for "
                f"{len(ambiguous)} requested resource(s): {preview}{suffix}"
            )
        return value

    def inventory(self, measure_volumes: bool = True) -> DockerInventory:
        inv = DockerInventory()
        # Warnings must not leak between inventory calls; a transient failure in
        # one sweep must not permanently mark every later inventory incomplete.
        self.warnings = []
        version = self.runner.run(["docker", "version", "--format", "{{.Server.Version}}"])
        if not version.ok:
            inv.errors.append(f"Docker is unavailable: {version.stderr.strip() or version.stdout.strip()}")
            return inv

        containers: list[DockerContainer] = []
        ids_result = self.runner.run(["docker", "ps", "-aq", "--no-trunc"])
        if not ids_result.ok:
            inv.errors.append(
                "could not list containers (docker ps -aq): "
                f"{ids_result.stderr.strip() or ids_result.stdout.strip()}"
            )
        ids = [line.strip() for line in ids_result.stdout.splitlines() if line.strip()]
        for raw in self._inspect("container", ids):
            config = raw.get("Config")
            state = raw.get("State")
            mounts = raw.get("Mounts", [])
            raw_id = raw.get("Id")
            if (
                not isinstance(config, dict)
                or not isinstance(state, dict)
                or not isinstance(mounts, list)
                or any(not isinstance(mount, dict) for mount in mounts)
                or not isinstance(raw_id, str)
                or not raw_id
            ):
                inv.errors.append(
                    "docker container inspect returned malformed Config/State/Mounts/Id "
                    f"for a record; inventory is incomplete"
                )
                continue
            labels = LabelSet.parse(config.get("Labels"))
            image_id = raw.get("Image")
            size_bytes = _int_value(raw.get("SizeRw"))
            if size_bytes is None:
                inv.errors.append(
                    "docker container inspect returned a non-numeric SizeRw; "
                    "inventory is incomplete"
                )
                continue
            containers.append(
                DockerContainer(
                    id=str(raw_id)[:64],
                    name=str(raw.get("Name") or "").lstrip("/"),
                    image=str(config.get("Image") or ""),
                    state=str(state.get("Status") or ""),
                    status=str(state.get("Status") or ""),
                    created_at=parse_timestamp(raw.get("Created")),
                    labels=labels,
                    mounts=mounts,
                    size_bytes=size_bytes,
                    image_id=str(image_id) if isinstance(image_id, str) else "",
                )
            )
        inv.containers = containers
        in_use_volumes: dict[str, list[str]] = {}
        in_use_images: dict[str, list[str]] = {}
        for container in containers:
            for mount in container.mounts:
                if mount.get("Type") == "volume" and mount.get("Name"):
                    in_use_volumes.setdefault(str(mount["Name"]), []).append(container.name)
            # Use Docker's resolved image ID, not the mutable tag reference.
            if container.image_id:
                in_use_images.setdefault(container.image_id, []).append(container.name)
            elif container.image:
                in_use_images.setdefault(container.image, []).append(container.name)

        volume_names_result = self.runner.run(["docker", "volume", "ls", "-q"])
        if not volume_names_result.ok:
            inv.errors.append(
                "could not list volumes (docker volume ls -q): "
                f"{volume_names_result.stderr.strip() or volume_names_result.stdout.strip()}"
            )
        volume_names = [line.strip() for line in volume_names_result.stdout.splitlines() if line.strip()]
        volumes: list[DockerVolume] = []
        for raw in self._inspect("volume", volume_names, exact_names=True):
            name = raw.get("Name")
            mountpoint = raw.get("Mountpoint")
            if (
                not isinstance(name, str)
                or not name
                or not isinstance(mountpoint, str)
                or not isinstance(raw.get("Driver", ""), str)
            ):
                inv.errors.append(
                    "docker volume inspect returned malformed Name/Mountpoint/Driver "
                    "for a record; inventory is incomplete"
                )
                continue
            labels = LabelSet.parse(raw.get("Labels"))
            anonymous = (
                labels.get("com.docker.volume.anonymous") is not None
                or (len(name) == 64 and all(c in "0123456789abcdef" for c in name))
            )
            size = dir_size(Path(mountpoint)) if measure_volumes and mountpoint else 0
            volumes.append(
                DockerVolume(
                    name=name,
                    driver=str(raw.get("Driver") or ""),
                    labels=labels,
                    created_at=parse_timestamp(raw.get("CreatedAt")),
                    mountpoint=mountpoint,
                    in_use_by=tuple(in_use_volumes.get(name, [])),
                    size_bytes=size,
                    content_kind=classify_volume(mountpoint) if mountpoint else "unknown",
                    anonymous=anonymous,
                    instance_id=volume_instance_id(mountpoint),
                )
            )
        inv.volumes = volumes

        networks: list[DockerNetwork] = []
        network_ids_result = self.runner.run(["docker", "network", "ls", "-q"])
        if not network_ids_result.ok:
            inv.errors.append(
                "could not list networks (docker network ls -q): "
                f"{network_ids_result.stderr.strip() or network_ids_result.stdout.strip()}"
            )
        network_ids = [line.strip() for line in network_ids_result.stdout.splitlines() if line.strip()]
        for raw in self._inspect("network", network_ids):
            attached_raw = raw.get("Containers", {})
            raw_id = raw.get("Id")
            if (
                not isinstance(attached_raw, dict)
                or any(not isinstance(item, dict) for item in attached_raw.values())
                or not isinstance(raw_id, str)
                or not raw_id
            ):
                inv.errors.append(
                    "docker network inspect returned malformed Containers/Id for a "
                    "record; inventory is incomplete"
                )
                continue
            attached: list[str] = []
            for container in attached_raw.values():
                if container.get("Name"):
                    attached.append(str(container["Name"]))
            networks.append(
                DockerNetwork(
                    id=str(raw_id),
                    name=str(raw.get("Name") or ""),
                    driver=str(raw.get("Driver") or ""),
                    labels=LabelSet.parse(raw.get("Labels")),
                    created_at=parse_timestamp(raw.get("Created")),
                    containers=tuple(attached),
                )
            )
        inv.networks = networks

        images: list[DockerImage] = []
        image_ids_result = self.runner.run(["docker", "image", "ls", "-aq", "--no-trunc"])
        if not image_ids_result.ok:
            inv.errors.append(
                "could not list images (docker image ls -aq): "
                f"{image_ids_result.stderr.strip() or image_ids_result.stdout.strip()}"
            )
        image_ids = sorted({line.strip() for line in image_ids_result.stdout.splitlines() if line.strip()})
        for raw in self._inspect("image", image_ids):
            repo_tags = raw.get("RepoTags", [])
            config = raw.get("Config", {})
            image_id = raw.get("Id")
            if (
                not isinstance(repo_tags, list)
                or any(not isinstance(tag, str) for tag in repo_tags)
                or not isinstance(config, dict)
                or not isinstance(image_id, str)
                or not image_id
            ):
                inv.errors.append(
                    "docker image inspect returned malformed RepoTags/Config/Id for a "
                    "record; inventory is incomplete"
                )
                continue
            names = in_use_images.get(image_id, [])
            if not names:
                for tag in repo_tags:
                    if isinstance(tag, str):
                        names.extend(in_use_images.get(tag, []))
            if repo_tags and repo_tags[0] != "<none>:<none>":
                repository, _, tag = repo_tags[0].rpartition(":")
                if not repository:
                    repository, tag = tag, ""
            else:
                repository, tag = "", ""
            size_bytes = _int_value(raw.get("Size"))
            if size_bytes is None:
                inv.errors.append(
                    "docker image inspect returned a non-numeric Size; inventory is "
                    "incomplete"
                )
                continue
            images.append(
                DockerImage(
                    id=image_id,
                    repository=repository,
                    tag=tag,
                    labels=LabelSet.parse(config.get("Labels")),
                    created_at=parse_timestamp(raw.get("Created")),
                    size_bytes=size_bytes,
                    in_use_by=tuple(sorted(set(names))),
                    dangling=not repo_tags or repo_tags == ["<none>:<none>"],
                    repo_tags=tuple(repo_tags),
                )
            )
        inv.images = images

        usage = self.runner.run(["docker", "system", "df", "--format", "{{json .}}"])
        if usage.ok:
            for item in _json_lines(usage.stdout):
                inv.usage[str(item.get("Type") or "unknown")] = item
        else:
            inv.errors.append(f"docker system df failed: {usage.stderr.strip()}")
        inv.errors.extend(self.warnings)
        return inv

    def stop_container(self, name_or_id: str, timeout: int = 15) -> CommandResult:
        return self.runner.run(
            ["docker", "stop", "--time", str(timeout), name_or_id], timeout=timeout + 30
        )

    def remove_container(self, name_or_id: str) -> CommandResult:
        return self.runner.run(["docker", "rm", name_or_id], timeout=60)

    def remove_volume(self, name: str) -> CommandResult:
        return self.runner.run(["docker", "volume", "rm", name], timeout=60)

    def remove_network(self, name_or_id: str) -> CommandResult:
        return self.runner.run(["docker", "network", "rm", name_or_id], timeout=60)

    def remove_image(self, image_id: str) -> CommandResult:
        # --no-prune keeps Docker from deleting untagged parent images that never
        # passed ownership or retention checks.
        return self.runner.run(
            ["docker", "image", "rm", "--no-prune", image_id], timeout=120
        )

    def prune_build_cache(self, until_hours: int, keep_bytes: int) -> CommandResult:
        args = ["docker", "builder", "prune", "--force"]
        if until_hours > 0:
            args.extend(["--filter", f"until={until_hours}h"])
        if keep_bytes > 0:
            args.extend(["--keep-storage", str(keep_bytes)])
        return self.runner.run(args, timeout=300)

    def build_cache_usage(self) -> tuple[int, int]:
        result = self.runner.run(["docker", "buildx", "du"], timeout=60)
        if not result.ok:
            return 0, 0
        total = 0
        reclaimable = 0
        for line in result.stdout.splitlines():
            low = line.lower()
            if low.startswith("total:"):
                total = _parse_size(line.split(":", 1)[1])
            elif low.startswith("reclaimable:"):
                reclaimable = _parse_size(line.split(":", 1)[1])
        return total, reclaimable

    def create_volume(self, name: str, labels: dict[str, str]) -> CommandResult:
        args = ["docker", "volume", "create", "--name", name]
        for key, value in labels.items():
            args.extend(["--label", f"{key}={value}"])
        return self.runner.run(args, timeout=30)

    def create_network(self, name: str, labels: dict[str, str]) -> CommandResult:
        args = ["docker", "network", "create", "--driver", "bridge", "--attachable"]
        for key, value in labels.items():
            args.extend(["--label", f"{key}={value}"])
        args.append(name)
        return self.runner.run(args, timeout=30)


def _parse_size(text: str) -> int:
    value = text.strip().replace(",", "")
    units = {"B": 1, "KB": 1000, "MB": 1000**2, "GB": 1000**3, "TB": 1000**4,
             "KIB": 1024, "MIB": 1024**2, "GIB": 1024**3, "TIB": 1024**4}
    number = ""
    unit = ""
    for char in value:
        if char.isdigit() or char in ".-":
            number += char
        elif not char.isspace():
            unit += char
    try:
        return int(float(number) * units.get(unit.upper(), 1))
    except ValueError:
        return 0
