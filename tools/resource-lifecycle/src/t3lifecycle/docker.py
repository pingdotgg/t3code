from __future__ import annotations

import http.client
import json
import os
import select
import shutil
import socket
import stat
import struct
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Sequence
from urllib.parse import quote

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


# `git rev-parse --local-env-vars`: these describe the caller's repository,
# not the worktree explicitly targeted by a lifecycle probe.
_GIT_LOCAL_ENV = frozenset({
    "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT", "GIT_OBJECT_DIRECTORY", "GIT_DIR", "GIT_WORK_TREE",
    "GIT_IMPLICIT_WORK_TREE", "GIT_GRAFT_FILE", "GIT_INDEX_FILE",
    "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE", "GIT_PREFIX",
    "GIT_SHALLOW_FILE", "GIT_COMMON_DIR",
})

class CommandRunner:
    def __init__(self, timeout: float = 60.0) -> None:
        self.timeout = timeout
        self.commands: list[list[str]] = []

    def run(self, args: Sequence[str], timeout: float | None = None, check: bool = False) -> CommandResult:
        argv = [str(a) for a in args]
        self.commands.append(argv)
        env = None
        if argv[:2] == ["git", "-C"]:
            env = {key: value for key, value in os.environ.items() if key not in _GIT_LOCAL_ENV}
        try:
            proc = subprocess.run(
                argv,
                env=env,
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


def _inspect_matches(
    requested: str,
    resource: dict[str, Any],
    *,
    exact_names: bool = False,
    allow_short_id: bool = False,
) -> bool:
    """Match a requested Docker ID/name against an inspect response.

    `docker network ls -q` returns a short ID while inspect returns the full ID,
    so those requests may match a unique full-ID prefix. Container and image
    listings use `--no-trunc`, so their IDs must match exactly: matching a
    truncated record could otherwise verify two different resources at once.
    Volume names are not IDs: a prefix must never match a different volume.
    """
    for field in ("Id", "Name"):
        candidate = resource.get(field)
        if not isinstance(candidate, str) or not candidate:
            continue
        if candidate == requested:
            return True
        if exact_names or not allow_short_id:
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
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(path, flags)
    except OSError:
        return None
    try:
        # `lstat` describes the path before open(); the descriptor is what is
        # actually read, so validate it after opening to close the swap window.
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return None
        with os.fdopen(fd, "rb") as handle:
            fd = -1
            return handle.read(limit).decode("utf-8", "ignore").strip()
    except OSError:
        return None
    finally:
        if fd >= 0:
            os.close(fd)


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


def _daemon_is_local(peer: socket.socket) -> bool:
    """Verify the connected Unix peer, not a hostname or a socket pathname."""
    creds = struct.Struct("3i")
    try:
        pid, uid, _ = creds.unpack(peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, creds.size))
        if pid <= 0 or uid != 0 or os.readlink("/proc/self") != str(os.getpid()):
            return False
        # Only support the distribution's root-owned native daemon. A Unix
        # socket or a process merely named dockerd could be a remote proxy.
        binary = os.stat("/usr/bin/dockerd", follow_symlinks=False)
        if not stat.S_ISREG(binary.st_mode) or binary.st_uid != 0 or binary.st_mode & 0o022:
            return False
        # SO_PEERPIDFD (Linux 6.5+) pins the actual peer rather than opening
        # a pidfd by numeric PID, which could already have been recycled.
        pidfd = peer.getsockopt(socket.SOL_SOCKET, getattr(socket, "SO_PEERPIDFD", 77))
        try:
            proc = os.open(f"/proc/{pid}", os.O_PATH | os.O_DIRECTORY)
            try:
                poller = select.poll()
                poller.register(pidfd, select.POLLIN)
                return (
                    os.path.samestat(binary, os.stat("exe", dir_fd=proc))
                    and os.path.samestat(os.stat("/proc/self/ns/mnt"), os.stat("ns/mnt", dir_fd=proc))
                    and os.path.samestat(os.stat("/proc/self/root"), os.stat("root", dir_fd=proc))
                    and not poller.poll(0)
                )
            finally:
                os.close(proc)
        finally:
            os.close(pidfd)
    except (OSError, struct.error):
        return False


class DockerClient:
    def __init__(self, runner: CommandRunner | None = None) -> None:
        self.runner = runner or CommandRunner()
        self.warnings: list[str] = []

    def available(self) -> bool:
        result = self.runner.run(["docker", "version", "--format", "{{.Server.Version}}"])
        return result.ok

    def _unix_endpoint(self) -> str | None:
        if sys.platform != "linux" or not hasattr(socket, "SO_PEERCRED"):
            return None
        context = os.environ.get("DOCKER_CONTEXT")
        endpoint = os.environ.get("DOCKER_HOST")
        # Do not infer precedence when both overrides are supplied.
        if context and endpoint:
            return None
        if not endpoint:
            argv = ["docker", "context", "inspect", "--format", '{{(index .Endpoints "docker").Host}}']
            if context:
                argv.append(context)
            try:
                result = self.runner.run(argv)
            except (OSError, UnicodeError):
                return None
            if not result.ok:
                return None
            endpoint = result.stdout.strip()
        if not endpoint.startswith("unix:///") or any(c in endpoint for c in "\0\r\n?#"):
            return None
        return endpoint[len("unix://"):]

    def _inspect_local_volumes(
        self, names: list[str], warnings: list[str],
    ) -> dict[str, dict[str, Any]] | None:
        endpoint = self._unix_endpoint()
        if not endpoint:
            return None
        result: dict[str, dict[str, Any]] = {}
        for name in names:
            verified = False
            try:
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as peer:
                    peer.settimeout(self.runner.timeout)
                    peer.connect(endpoint)
                    if not _daemon_is_local(peer):
                        return None
                    verified = True
                    # Read the mountpoint over this same verified connection. A
                    # separate CLI invocation could use a different endpoint.
                    conn = http.client.HTTPConnection("localhost")
                    conn.auto_open = 0  # Never fall back to a TCP connection.
                    conn.sock = peer
                    try:
                        conn.request(
                            "GET", f"/volumes/{quote(name, safe='')}",
                            headers={"Connection": "close"},
                        )
                        with conn.getresponse() as response:
                            if response.status != 200:
                                raise ValueError(f"HTTP {response.status}")
                            body = response.read(1024 * 1024 + 1)
                    finally:
                        conn.close()
                    if len(body) > 1024 * 1024:
                        raise ValueError("response exceeds size limit")
                    raw = json.loads(body)
                    if not isinstance(raw, dict) or raw.get("Name") != name:
                        raise ValueError("unexpected volume record")
                    result[name] = raw
            except (OSError, ValueError, http.client.HTTPException) as exc:
                if not verified:
                    return None
                warnings.append(f"Docker volume {name}: verified daemon inspect failed ({exc})")
        return result

    def _inspect(
        self,
        kind: str,
        ids: list[str],
        *,
        exact_names: bool = False,
        allow_short_id: bool = False,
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
        matches_by_request: dict[str, list[dict[str, Any]]] = {}
        assigned_to: dict[int, list[str]] = {}
        for requested in ids:
            matches = [
                item
                for item in value
                if _inspect_matches(
                    requested,
                    item,
                    exact_names=exact_names,
                    allow_short_id=allow_short_id,
                )
            ]
            matches_by_request[requested] = matches
            for item in matches:
                assigned_to.setdefault(id(item), []).append(requested)
        missing: list[str] = []
        ambiguous: list[str] = []
        for requested, matches in matches_by_request.items():
            if not matches:
                missing.append(requested)
            elif len({id(item) for item in matches}) > 1:
                ambiguous.append(requested)
            elif any(len(assigned_to[id(item)]) > 1 for item in matches):
                # One response record cannot verify two requested resources.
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

    def inventory(self, measure_volumes: bool = True, *, probe_volumes: bool = True) -> DockerInventory:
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
        records = self._inspect("volume", volume_names, exact_names=True)
        local_by_name = (
            self._inspect_local_volumes(volume_names, inv.warnings) if probe_volumes and records else {}
        )
        probes: dict[str, tuple[str, int, str]] = {}
        volumes: list[DockerVolume] = []
        for raw in records:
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
            # Never probe a path from CLI metadata alone. Require the same
            # record from a verified peer and a native local-driver path.
            probe = (
                local_by_name is not None
                and local_by_name.get(name) == raw
                and raw.get("Driver") == "local"
                and os.path.isabs(mountpoint)
                and "\0" not in mountpoint
            )
            # With driver options, the inode can identify a mounted filesystem
            # rather than this Docker volume. Only trust plain directories.
            if probe and raw.get("Options") in (None, {}):
                instance = volume_instance_id(mountpoint)
                if instance:
                    size = dir_size(Path(mountpoint)) if measure_volumes else 0
                    probes[name] = (instance, size, classify_volume(mountpoint))
            volumes.append(
                DockerVolume(
                    name=name,
                    driver=str(raw.get("Driver") or ""),
                    labels=labels,
                    created_at=parse_timestamp(raw.get("CreatedAt")),
                    mountpoint=mountpoint,
                    in_use_by=tuple(in_use_volumes.get(name, [])),
                    anonymous=anonymous,
                )
            )
        if probes:
            # Bind each local observation to the same Docker record after the
            # filesystem reads. Never publish probes if peer verification fails.
            rechecked = self._inspect_local_volumes(list(probes), inv.warnings)
            if rechecked is None:
                local_by_name = None
            else:
                for volume in volumes:
                    name = volume.name
                    if name not in probes:
                        continue
                    if rechecked.get(name) != local_by_name[name]:
                        inv.warnings.append(f"Docker volume {name}: metadata could not be confirmed after probing")
                        continue
                    if volume_instance_id(volume.mountpoint) != probes[name][0]:
                        inv.warnings.append(f"Docker volume {name}: backing directory changed during the probe")
                        continue
                    volume.instance_id, volume.size_bytes, volume.content_kind = probes[name]
        if local_by_name is None:
            inv.warnings.append(
                "Docker volume identity, size and contents were not measured: the dockerd peer "
                "could not be verified (including systemd socket activation when systemd owns "
                "the listener); volume reporting is metadata-only"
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
        for raw in self._inspect("network", network_ids, allow_short_id=True):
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
            # Docker 24 emits null for an untagged image; only a non-null non-list
            # value is malformed.
            repo_tags = raw.get("RepoTags")
            if repo_tags is None:
                repo_tags = []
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
