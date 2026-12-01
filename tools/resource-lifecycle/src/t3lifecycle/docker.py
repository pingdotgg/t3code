from __future__ import annotations

import json
import os
import shutil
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


def _inspect_matches(requested: str, resource: dict[str, Any]) -> bool:
    """Match a requested Docker ID/name against an inspect response.

    `docker network ls -q` returns a short ID while inspect returns the full ID,
    so allow a prefix match once the requested value is ID-length.
    """
    for field in ("Id", "Name"):
        candidate = resource.get(field)
        if not isinstance(candidate, str) or not candidate:
            continue
        if candidate == requested:
            return True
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
            version = (root / "PG_VERSION").read_text(errors="ignore").strip()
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


class DockerClient:
    def __init__(self, runner: CommandRunner | None = None) -> None:
        self.runner = runner or CommandRunner()
        self.warnings: list[str] = []

    def available(self) -> bool:
        result = self.runner.run(["docker", "version", "--format", "{{.Server.Version}}"])
        return result.ok

    def _inspect(self, kind: str, ids: list[str]) -> list[dict[str, Any]]:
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
        missing = [
            requested
            for requested in ids
            if not any(_inspect_matches(requested, item) for item in value)
        ]
        if missing:
            preview = ", ".join(missing[:5])
            suffix = "" if len(missing) <= 5 else f" (+{len(missing) - 5} more)"
            self.warnings.append(
                f"docker {kind} inspect could not verify {len(missing)} requested "
                f"resource(s): {preview}{suffix}"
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
            config = raw.get("Config") or {}
            state = raw.get("State") or {}
            mounts = raw.get("Mounts") or []
            containers.append(
                DockerContainer(
                    id=str(raw.get("Id") or "")[:64],
                    name=str(raw.get("Name") or "").lstrip("/"),
                    image=str(config.get("Image") or ""),
                    state=str(state.get("Status") or ""),
                    status=str(state.get("Status") or ""),
                    created_at=parse_timestamp(raw.get("Created")),
                    labels=LabelSet.parse(config.get("Labels")),
                    mounts=[m for m in mounts if isinstance(m, dict)],
                    size_bytes=int(raw.get("SizeRw") or 0),
                )
            )
        inv.containers = containers
        in_use_volumes: dict[str, list[str]] = {}
        in_use_images: dict[str, list[str]] = {}
        for container in containers:
            for mount in container.mounts:
                if mount.get("Type") == "volume" and mount.get("Name"):
                    in_use_volumes.setdefault(str(mount["Name"]), []).append(container.name)
            if container.image:
                in_use_images.setdefault(container.image, []).append(container.name)

        volume_names_result = self.runner.run(["docker", "volume", "ls", "-q"])
        if not volume_names_result.ok:
            inv.errors.append(
                "could not list volumes (docker volume ls -q): "
                f"{volume_names_result.stderr.strip() or volume_names_result.stdout.strip()}"
            )
        volume_names = [line.strip() for line in volume_names_result.stdout.splitlines() if line.strip()]
        volumes: list[DockerVolume] = []
        for raw in self._inspect("volume", volume_names):
            name = str(raw.get("Name") or "")
            labels = LabelSet.parse(raw.get("Labels"))
            mountpoint = str(raw.get("Mountpoint") or "")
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
            attached: list[str] = []
            for container in (raw.get("Containers") or {}).values():
                if isinstance(container, dict) and container.get("Name"):
                    attached.append(str(container["Name"]))
            networks.append(
                DockerNetwork(
                    id=str(raw.get("Id") or ""),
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
            repo_tags = raw.get("RepoTags") or []
            image_id = str(raw.get("Id") or "")
            names = in_use_images.get(image_id, [])
            if not names:
                for tag in repo_tags:
                    if isinstance(tag, str):
                        names.extend(in_use_images.get(tag, []))
            repository, _, tag = " ".join(repo_tags).partition(":") if repo_tags else ("", "", "")
            images.append(
                DockerImage(
                    id=image_id,
                    repository=repository,
                    tag=tag,
                    labels=LabelSet.parse((raw.get("Config") or {}).get("Labels")),
                    created_at=parse_timestamp(raw.get("Created")),
                    size_bytes=int(raw.get("Size") or 0),
                    in_use_by=tuple(sorted(set(names))),
                    dangling=not repo_tags or repo_tags == ["<none>:<none>"],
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
        return self.runner.run(["docker", "image", "rm", image_id], timeout=120)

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
