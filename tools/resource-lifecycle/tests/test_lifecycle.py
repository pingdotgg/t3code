from __future__ import annotations

import argparse
import io
import json
import os
import socket
import struct
import sqlite3
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from t3lifecycle.adoption import (
    AdoptionError,
    build_adoption,
    find_target,
    register_adoption,
)
from t3lifecycle.caches import (
    CacheScan,
    CacheUsage,
    execute_cache_decision,
    plan_caches,
    playwright_referenced_dirs,
    scan_caches,
)
from t3lifecycle.config import (
    CacheConfig,
    Config,
    ConfigError,
    PathsConfig,
    RetentionConfig,
    SafetyConfig,
    StorageConfig,
    load_config,
)
from t3lifecycle.cli import _load, cmd_adopt, cmd_auto, cmd_verify, main
from t3lifecycle.docker import (
    CommandResult,
    CommandRunner,
    DockerClient,
    _read_bounded_regular,
)
from t3lifecycle.executor import (
    _execute_one,
    _inventory_summary,
    build_plan,
    run_cleanup,
)
from t3lifecycle.model import (
    Decision,
    DockerContainer,
    DockerImage,
    DockerInventory,
    DockerNetwork,
    DockerVolume,
    LabelSet,
    Ownership,
    Project,
    StorageSnapshot,
    Thread,
    WorktreeState,
    parse_timestamp,
    resource_identity,
)
from t3lifecycle.policy import (
    CleanupContext,
    plan_build_cache,
    plan_containers,
    plan_images,
    plan_networks,
    plan_volumes,
)
from t3lifecycle.registry import Registry, RegistryError
from t3lifecycle.reporting import FileLock, LockBusy, format_summary, send_alert
from t3lifecycle.storage import evaluate, snapshot as storage_snapshot
from t3lifecycle.t3state import T3Snapshot, load_t3_snapshot, task_is_retired
from t3lifecycle.worktrees import (
    WorktreeAudit,
    _registered_worktrees,
    audit_scratch,
    audit_worktrees,
    git_dirty,
    is_linked_worktree,
    plan_worktrees,
)

NOW = datetime.now(timezone.utc)
OLD = NOW - timedelta(days=60)


def make_config(root: Path, **safety) -> Config:
    config = Config()
    config.paths = PathsConfig(
        base_dir=str(root),
        state_dir=str(root / "state"),
        worktrees_dir=str(root / "worktrees"),
        scratch_dir=str(root / "scratch"),
        npm_cache=str(root / "caches" / "npm"),
        uv_cache=str(root / "caches" / "uv"),
        pip_cache=str(root / "caches" / "pip"),
        playwright_cache=str(root / "caches" / "playwright"),
        corepack_cache=str(root / "caches" / "corepack"),
        pnpm_store=str(root / "caches" / "pnpm"),
        yarn_cache=str(root / "caches" / "yarn"),
    ).resolve()
    config.storage = StorageConfig(check_mount="/", auto_cleanup=True)
    config.retention = RetentionConfig()
    config.safety = SafetyConfig(**{"dry_run": False, **safety})
    config.caches = CacheConfig()
    for directory in (config.paths.state_dir, config.paths.worktrees_dir, config.paths.scratch_dir):
        Path(directory).mkdir(parents=True, exist_ok=True)
    return config


def make_thread(
    thread_id: str = "thread-1",
    *,
    project_id: str = "project-1",
    worktree: str | None = None,
    deleted: bool = False,
    archived: bool = False,
    updated: datetime | None = None,
    settled: datetime | None = None,
    run_status: str | None = None,
    cwd: str | None = None,
) -> Thread:
    return Thread(
        id=thread_id,
        project_id=project_id,
        title="thread",
        worktree_path=worktree,
        branch="t3/branch",
        created_at=OLD,
        updated_at=updated,
        settled_at=settled,
        archived=archived,
        deleted=deleted,
        latest_run_status=run_status,
        session_cwds=(cwd,) if cwd else (),
    )


def make_snapshot(threads=(), active=(), projects=None) -> T3Snapshot:
    snapshot = T3Snapshot(available=True, complete=True, database="test")
    for project in projects or [Project("project-1", "project", "/repo")]:
        snapshot.projects[project.id] = project
    for thread in threads:
        snapshot.threads[thread.id] = thread
        if thread.worktree_path:
            snapshot.worktree_threads.setdefault(thread.worktree_path, []).append(thread.id)
    snapshot.active_thread_ids = set(active)
    return snapshot


def managed_labels(kind: str = "volume", **extra: str) -> LabelSet:
    values = {
        "io.t3code.managed": "true",
        "io.t3code.owner": "t3code",
        "io.t3code.schema": "1",
        "io.t3code.resource": kind,
        "io.t3code.state": "retired",
        **extra,
    }
    return LabelSet(values)


def volume_ownership(
    name: str, task_id: str, *, created=OLD, lifecycle="retired", instance_id=None
) -> Ownership:
    return Ownership(
        managed=True,
        owner="t3code",
        task_id=task_id,
        resource_type="volume",
        created_at=created,
        lifecycle=lifecycle,
        source="adoption",
        verified=True,
        identity=resource_identity(
            "volume",
            name,
            docker_id=f"vol-{name}" if instance_id is None else instance_id,
            created_at=created,
        ),
    )


def container_ownership(name: str, task_id: str, *, created=OLD, lifecycle="retired") -> Ownership:
    return Ownership(
        managed=True,
        owner="t3code",
        task_id=task_id,
        resource_type="container",
        created_at=created,
        lifecycle=lifecycle,
        source="adoption",
        verified=True,
        identity=resource_identity(
            "container", name, docker_id=f"id-{name}", created_at=created
        ),
    )


def container(name="c1", state="exited", labels=None, created=OLD, mounts=()):
    return DockerContainer(
        id=f"id-{name}",
        name=name,
        image="image:1",
        state=state,
        status=state,
        created_at=created,
        labels=labels or LabelSet(),
        mounts=list(mounts),
    )


def volume(
    name="v1",
    labels=None,
    created=OLD,
    in_use=(),
    content_kind="config",
    anonymous=False,
    size=1024,
    instance_id=None,
):
    return DockerVolume(
        name=name,
        driver="local",
        labels=labels or LabelSet(),
        created_at=created,
        mountpoint="/nonexistent",
        in_use_by=tuple(in_use),
        size_bytes=size,
        content_kind=content_kind,
        anonymous=anonymous,
        instance_id=f"vol-{name}" if instance_id is None else instance_id,
    )


def inventory(containers=(), volumes=(), networks=(), images=(), errors=()) -> DockerInventory:
    return DockerInventory(
        containers=list(containers),
        volumes=list(volumes),
        networks=list(networks),
        images=list(images),
        errors=list(errors),
    )


def context(config, snapshot, registry=None, worktrees=None, level="routine") -> CleanupContext:
    return CleanupContext(
        config=config,
        snapshot=snapshot,
        registry=registry or Registry.load(config.registry_path),
        worktrees=worktrees or WorktreeAudit(),
        level=level,
        now=NOW,
    )


def outcomes(decisions: list[Decision]) -> dict[str, str]:
    return {decision.name: decision.outcome for decision in decisions}


class OwnershipTests(unittest.TestCase):
    def test_labels_roundtrip_and_registry_persistence(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = make_config(root)
            ownership = Ownership(
                managed=True,
                owner="t3code",
                project_id="project-1",
                task_id="thread-1",
                resource_type="volume",
                role="postgres",
                created_at=OLD,
                verified=True,
            )
            labels = LabelSet(ownership.labels())
            parsed = Ownership.from_labels(labels)
            self.assertTrue(parsed.managed)
            self.assertEqual(parsed.task_id, "thread-1")
            self.assertEqual(parsed.role, "postgres")
            self.assertEqual(parsed.created_at, OLD)

            registry = Registry.load(config.registry_path)
            registry.put("volume", "vol-1", ownership)
            registry.save()
            reloaded = Registry.load(config.registry_path)
            stored = reloaded.get("volume", "vol-1")
            self.assertIsNotNone(stored)
            self.assertTrue(stored.managed)
            self.assertTrue(stored.verified)
            self.assertEqual(stored.task_id, "thread-1")

    def test_malformed_schema_label_does_not_crash(self):
        ownership = Ownership.from_labels(LabelSet({"io.t3code.managed": "true", "io.t3code.schema": "x"}))
        self.assertEqual(ownership.schema, 1)

    def test_registry_rejects_unknown_config_key(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "config.toml"
            path.write_text("[safety]\nallow_unowned = true\n")
            from t3lifecycle.config import ConfigError, load_config

            with self.assertRaises(ConfigError):
                load_config(path)


class DockerInventoryTests(unittest.TestCase):
    def test_malformed_inspect_json_marks_inventory_incomplete(self):
        container_id = "a" * 64
        runner = StubRunner(
            outputs={
                ("docker", "ps", "-aq", "--no-trunc"): f"{container_id}\n",
                ("docker", "container", "inspect", container_id): "not valid json {",
            }
        )
        inv = DockerClient(runner).inventory()
        self.assertTrue(
            any("container inspect returned malformed JSON" in error for error in inv.errors)
        )

    def test_non_list_inspect_json_marks_inventory_incomplete(self):
        volume_name = "v1"
        runner = StubRunner(
            outputs={
                ("docker", "volume", "ls", "-q"): f"{volume_name}\n",
                ("docker", "volume", "inspect", volume_name): '{"Name": "v1"}',
            }
        )
        inv = DockerClient(runner).inventory()
        self.assertTrue(
            any("volume inspect returned malformed JSON" in error for error in inv.errors)
        )

    def test_inspect_with_fewer_resources_marks_inventory_incomplete(self):
        first = "b" * 64
        second = "c" * 64
        payload = json.dumps(
            [
                {
                    "Id": first,
                    "Name": "/c1",
                    "Config": {"Image": "img", "Labels": {}},
                    "State": {"Status": "exited"},
                }
            ]
        )
        runner = StubRunner(
            outputs={
                ("docker", "ps", "-aq", "--no-trunc"): f"{first}\n{second}\n",
                ("docker", "container", "inspect", first, second): payload,
            }
        )
        inv = DockerClient(runner).inventory()
        self.assertTrue(
            any("returned 1 of 2 requested resources" in error for error in inv.errors)
        )
        self.assertTrue(
            any("could not verify 1 requested resource" in error for error in inv.errors)
        )

    def test_inspect_that_returns_a_different_resource_is_incomplete(self):
        requested = "d" * 64
        other = "e" * 64
        payload = json.dumps(
            [
                {
                    "Id": other,
                    "Name": "/other",
                    "Config": {"Image": "img", "Labels": {}},
                    "State": {"Status": "exited"},
                }
            ]
        )
        runner = StubRunner(
            outputs={
                ("docker", "ps", "-aq", "--no-trunc"): f"{requested}\n",
                ("docker", "container", "inspect", requested): payload,
            }
        )
        inv = DockerClient(runner).inventory()
        self.assertTrue(
            any("could not verify 1 requested resource" in error for error in inv.errors)
        )

    def test_valid_short_network_id_matches_full_inspect_id(self):
        short = "0123456789ab"
        full = short + "f" * 52
        payload = json.dumps(
            [
                {
                    "Id": full,
                    "Name": "bridge",
                    "Driver": "bridge",
                    "Labels": {},
                    "Containers": {},
                }
            ]
        )
        runner = StubRunner(
            outputs={
                ("docker", "network", "ls", "-q"): f"{short}\n",
                ("docker", "network", "inspect", short): payload,
            }
        )
        inv = DockerClient(runner).inventory()
        self.assertEqual(inv.errors, [])
        self.assertEqual([n.name for n in inv.networks], ["bridge"])

    def test_inspect_requires_a_distinct_record_for_each_full_id(self):
        prefix = "a" * 12
        first = prefix + "b" * 52
        second = prefix + "c" * 52
        payload = json.dumps(
            [
                {
                    "Id": prefix,
                    "Name": "/truncated",
                    "Config": {"Image": "img", "Labels": {}},
                    "State": {"Status": "exited"},
                },
                {
                    "Id": "z" * 64,
                    "Name": "/other",
                    "Config": {"Image": "img", "Labels": {}},
                    "State": {"Status": "exited"},
                },
            ]
        )
        runner = StubRunner(
            outputs={
                ("docker", "ps", "-aq", "--no-trunc"): f"{first}\n{second}\n",
                ("docker", "container", "inspect", first, second): payload,
            }
        )
        inv = DockerClient(runner).inventory()
        self.assertTrue(
            any("could not verify 2 requested resource" in error for error in inv.errors)
        )

    def test_volume_probes_require_verified_local_endpoint(self):
        with tempfile.TemporaryDirectory() as tmp:
            mountpoint = Path(tmp) / "volume-data"
            mountpoint.mkdir()
            (mountpoint / "PG_VERSION").write_text("16\n")
            raw = {"Name": "v1", "Driver": "local", "Mountpoint": str(mountpoint)}
            context_args = ("docker", "context", "inspect", "--format",
                            '{{(index .Endpoints "docker").Host}}', "remote")
            runner = StubRunner(outputs={
                ("docker", "info", "--format", "{{.Name}}"): socket.gethostname() + "\n",
                context_args: "ssh://other-host\n",
                ("docker", "volume", "ls", "-q"): "v1\n",
                ("docker", "volume", "inspect", "v1"): json.dumps([raw]),
            })
            client = DockerClient(runner)
            with mock.patch.dict(os.environ, {"DOCKER_CONTEXT": "remote"}, clear=True), \
                 mock.patch("t3lifecycle.docker.socket.socket") as connect, \
                 mock.patch("t3lifecycle.docker.dir_size") as size, \
                 mock.patch("t3lifecycle.docker.classify_volume") as classify, \
                 mock.patch("t3lifecycle.docker.volume_instance_id") as identity:
                for measure in (True, False):
                    remote = client.inventory(measure_volumes=measure).volumes[0]
                    self.assertEqual((remote.size_bytes, remote.content_kind, remote.instance_id), (0, "unknown", ""))
                self.assertIn(list(context_args), runner.commands)
                for probe in (connect, size, classify, identity):
                    probe.assert_not_called()

            for case in ("local", "systemd-listener", "namespace", "stale-peer", "unavailable-peer", "different-record"):
                with self.subTest(case=case), \
                     mock.patch.dict(os.environ, {"DOCKER_HOST": "unix:///run/docker.sock"}, clear=True), \
                     mock.patch("t3lifecycle.docker.socket.socket") as socket_factory, \
                     mock.patch("t3lifecycle.docker.os.readlink", return_value=str(os.getpid())), \
                     mock.patch("t3lifecycle.docker.os.open", return_value=35), \
                     mock.patch("t3lifecycle.docker.os.close") as close, \
                     mock.patch("t3lifecycle.docker.os.stat", wraps=os.stat) as peer_stat, \
                     mock.patch("t3lifecycle.docker.select.poll") as poll, \
                     mock.patch("t3lifecycle.docker.http.client.HTTPConnection") as http, \
                     mock.patch("t3lifecycle.docker.dir_size", return_value=3) as size, \
                     mock.patch("t3lifecycle.docker.classify_volume", return_value="postgres:16") as classify, \
                     mock.patch("t3lifecycle.docker.volume_instance_id", return_value="1:2") as identity:
                    own = mock.Mock(st_dev=1, st_ino=1, st_uid=0, st_mode=0o100755)
                    other = mock.Mock(st_dev=1, st_ino=2)
                    peer_stat.side_effect = [own, other if case == "systemd-listener" else own,
                                             own, other if case == "namespace" else own, own, own] * 2
                    poll.return_value.poll.return_value = [(34, 1)] if case == "stale-peer" else []
                    peer = socket_factory.return_value.__enter__.return_value
                    peer.getsockopt.side_effect = [struct.pack("3i", 123, 0, 0),
                                                   OSError("unsupported") if case == "unavailable-peer" else 34] * 2
                    conn = http.return_value
                    response = conn.getresponse.return_value.__enter__.return_value
                    response.status = 200
                    record = {**raw, "Mountpoint": "/different"} if case == "different-record" else raw
                    response.read.return_value = json.dumps(record).encode()
                    inv = client.inventory()
                    local, = inv.volumes
                    self.assertEqual(peer.connect.call_args_list, [mock.call("/run/docker.sock")] * (2 if case == "local" else 1))
                    if case == "local":
                        self.assertIs(conn.sock, peer)
                        self.assertEqual((local.size_bytes, local.content_kind, local.instance_id), (3, "postgres:16", "1:2"))
                        size.assert_called_once_with(mountpoint)
                        classify.assert_called_once_with(str(mountpoint))
                        self.assertEqual(identity.call_args_list, [mock.call(str(mountpoint))] * 2)
                        self.assertEqual(close.call_args_list, [mock.call(35), mock.call(34)] * 2)
                    else:
                        self.assertEqual((local.size_bytes, local.content_kind, local.instance_id), (0, "unknown", ""))
                        for probe in (size, classify, identity):
                            probe.assert_not_called()
                        if case != "different-record":
                            http.assert_not_called()
                            self.assertTrue(any("identity, size and contents were not measured" in w
                                                and "systemd socket activation" in w for w in inv.warnings))

    def test_volume_probes_keep_verified_peers_and_recheck_identity(self):
        first = {"Name": "v1", "Driver": "local", "Mountpoint": "/volumes/v1"}
        second = {**first, "Name": "v2", "Mountpoint": "/volumes/v2"}
        bind = {**first, "Name": "bind", "Options": {"o": "bind", "device": "/target"}}
        runner = StubRunner(outputs={
            ("docker", "volume", "ls", "-q"): "v1\nv2\nbind\n",
            ("docker", "volume", "inspect", "v1", "v2", "bind"): json.dumps([first, second, bind]),
        })

        def response(status, record=None):
            conn = mock.MagicMock()
            reply = conn.getresponse.return_value.__enter__.return_value
            reply.status = status
            reply.read.return_value = json.dumps(record).encode()
            return conn

        for case in ("missing-initially", "missing-after-probe", "changed-after-probe", "changed-inode", "lost-peer"):
            with self.subTest(case=case), \
                 mock.patch.dict(os.environ, {"DOCKER_HOST": "unix:///run/docker.sock"}, clear=True), \
                 mock.patch("t3lifecycle.docker.socket.socket"), \
                 mock.patch("t3lifecycle.docker._daemon_is_local", side_effect=[True] * 4 + [case != "lost-peer"]), \
                 mock.patch("t3lifecycle.docker.http.client.HTTPConnection") as http, \
                 mock.patch("t3lifecycle.docker.volume_instance_id", side_effect=["1:2", "1:2", "1:2", "1:3"] if case == "changed-inode" else None, return_value="1:2") as identity, \
                 mock.patch("t3lifecycle.docker.dir_size", return_value=123), \
                 mock.patch("t3lifecycle.docker.classify_volume", return_value="postgres:16"):
                initial = response(404) if case == "missing-initially" else response(200, second)
                final = {
                    "changed-after-probe": response(200, {**second, "CreatedAt": "changed"}),
                    "changed-inode": response(200, second),
                }.get(case, response(404))
                http.side_effect = [response(200, first), initial, response(200, bind), response(200, first), final]
                inv = DockerClient(runner).inventory()
                self.assertEqual(inv.errors, [])
                by_name = {item.name: item for item in inv.volumes}
                expected = ("", 0, "unknown") if case == "lost-peer" else ("1:2", 123, "postgres:16")
                self.assertEqual((by_name["v1"].instance_id, by_name["v1"].size_bytes, by_name["v1"].content_kind), expected)
                for name in ("v2", "bind"):
                    self.assertEqual((by_name[name].instance_id, by_name[name].size_bytes, by_name[name].content_kind), ("", 0, "unknown"))
                calls = [mock.call("/volumes/v1")]
                if case != "missing-initially":
                    calls.append(mock.call("/volumes/v2"))
                if case != "lost-peer":
                    calls.append(mock.call("/volumes/v1"))
                if case == "changed-inode":
                    calls.append(mock.call("/volumes/v2"))
                self.assertEqual(identity.call_args_list, calls)
                warning = "could not be verified" if case == "lost-peer" else "volume v2"
                self.assertTrue(any(warning in w for w in inv.warnings))

    def test_revalidation_skips_local_probes_but_checks_volume_inventory(self):
        raw = {"Name": "v1", "Driver": "local", "Mountpoint": "/volumes/v1"}
        inspect = ("docker", "volume", "inspect", "v1")
        for valid in (True, False):
            with self.subTest(valid=valid):
                runner = StubRunner(outputs={
                    ("docker", "volume", "ls", "-q"): "v1\n",
                    inspect: json.dumps([raw if valid else {**raw, "Name": "other"}]),
                })
                client = DockerClient(runner)
                with mock.patch.object(client, "_inspect_local_volumes") as probe:
                    inv = client.inventory(measure_volumes=False, probe_volumes=False)
                probe.assert_not_called()
                self.assertIn(list(inspect), runner.commands)
                self.assertEqual(bool(inv.errors), not valid)
                if valid:
                    volume, = inv.volumes
                    self.assertEqual((volume.name, volume.instance_id, volume.size_bytes), ("v1", "", 0))
                    self.assertEqual(inv.warnings, [])

    def test_null_repotags_is_accepted_for_untagged_images(self):
        image_id = "sha256:" + "f" * 64
        payload = json.dumps(
            [
                {
                    "Id": image_id,
                    "RepoTags": None,
                    "Config": {},
                    "Created": "2026-01-01T00:00:00Z",
                    "Size": 10,
                }
            ]
        )
        runner = StubRunner(
            outputs={
                ("docker", "image", "ls", "-aq", "--no-trunc"): f"{image_id}\n",
                ("docker", "image", "inspect", image_id): payload,
            }
        )
        inv = DockerClient(runner).inventory(measure_volumes=False)
        self.assertEqual(inv.errors, [])
        self.assertEqual([image.id for image in inv.images], [image_id])

    def test_pg_version_read_rejects_a_symlink_and_accepts_a_regular_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            real = Path(tmp) / "real"
            real.write_text("16")
            link = Path(tmp) / "PG_VERSION"
            link.symlink_to(real)
            self.assertIsNone(_read_bounded_regular(link))
            self.assertEqual(_read_bounded_regular(real), "16")

    def test_failed_listing_marks_inventory_incomplete(self):
        cases = [
            ("containers", ("docker", "ps", "-aq", "--no-trunc"), "could not list containers"),
            ("volumes", ("docker", "volume", "ls", "-q"), "could not list volumes"),
            ("networks", ("docker", "network", "ls", "-q"), "could not list networks"),
            ("images", ("docker", "image", "ls", "-aq", "--no-trunc"), "could not list images"),
        ]
        for name, command, expected in cases:
            with self.subTest(name):
                client = DockerClient(StubRunner([command]))
                inv = client.inventory()
                self.assertTrue(inv.errors)
                self.assertTrue(any(expected in error for error in inv.errors))

    def test_warnings_do_not_leak_between_inventory_calls(self):
        runner = StubRunner(
            outputs={("docker", "volume", "ls", "-q"): "v1\n"},
            fail_commands=[("docker", "volume", "inspect", "v1")],
        )
        client = DockerClient(runner)
        first = client.inventory()
        self.assertTrue(any("inspect failed" in error for error in first.errors))
        client.runner = StubRunner()
        self.assertEqual(client.inventory().errors, [])


class PlanningTests(unittest.TestCase):
    def test_unowned_and_anonymous_resources_are_never_deleted(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            snapshot = make_snapshot()
            inv = inventory(
                containers=[container("legacy")],
                volumes=[volume("anon", anonymous=True)],
                networks=[
                    DockerNetwork("n1", "legacy-net", "bridge", LabelSet(), OLD, containers=())
                ],
                images=[
                    DockerImage("sha256:x", "legacy", "latest", LabelSet(), OLD, 1000, (), False)
                ],
            )
            ctx = context(config, snapshot)
            decisions = (
                plan_containers(ctx, inv)
                + plan_networks(ctx, inv)
                + plan_volumes(ctx, inv)
                + plan_images(ctx, inv)
            )
            self.assertEqual(
                {(decision.kind, decision.name) for decision in decisions},
                {
                    ("container", "legacy"),
                    ("network", "legacy-net"),
                    ("volume", "anon"),
                    ("image", "legacy:latest"),
                },
            )
            self.assertTrue(all(decision.outcome == "kept" for decision in decisions))
            self.assertTrue(all("unowned" in decision.reason for decision in decisions))

    def test_label_managed_volume_uses_docker_creation_time(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            thread = make_thread(deleted=True)
            snapshot = make_snapshot([thread])
            labels = managed_labels(**{"io.t3code.task": thread.id})
            decisions = plan_volumes(
                context(config, snapshot),
                inventory(volumes=[volume("v1", labels=labels, created=OLD)]),
            )
            decision, = decisions
            self.assertEqual((decision.name, decision.outcome), ("v1", "kept"))
            self.assertIs(decision.metadata["reportOnly"], True)
            self.assertFalse(decision.action)

    def test_compose_project_name_alone_is_not_ownership(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            thread = make_thread(deleted=True)
            snapshot = make_snapshot([thread])
            labels = LabelSet(
                {
                    "com.docker.compose.project": "t3-smoke",
                    "io.t3code.task": thread.id,
                }
            )
            decisions = plan_volumes(
                context(config, snapshot),
                inventory(volumes=[volume("v1", labels=labels, created=OLD)]),
            )
            self.assertEqual(decisions[0].outcome, "kept")
            self.assertIn("unowned", decisions[0].reason)

    def test_active_task_resources_are_kept(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            thread = make_thread(updated=NOW)
            snapshot = make_snapshot([thread], active=[thread.id])
            inv = inventory(
                containers=[container("c1", labels=managed_labels(kind="container", **{"io.t3code.task": thread.id}))],
                volumes=[
                    volume(
                        "v1",
                        labels=managed_labels(**{"io.t3code.task": thread.id}),
                        content_kind="postgres:16",
                    )
                ],
            )
            ctx = context(config, snapshot)
            decisions = plan_containers(ctx, inv) + plan_volumes(ctx, inv)
            self.assertTrue(all(decision.outcome == "kept" for decision in decisions))
            self.assertTrue(any("active" in decision.reason for decision in decisions))

    def test_stopped_container_of_retired_task_is_removed(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            thread = make_thread(deleted=True)
            snapshot = make_snapshot([thread])
            inv = inventory(
                containers=[
                    container("c1", labels=managed_labels(kind="container", **{"io.t3code.task": thread.id}))
                ]
            )
            decisions = plan_containers(context(config, snapshot), inv)
            self.assertEqual(decisions[0].outcome, "planned")
            self.assertEqual(decisions[0].action, "remove-container")

    def test_running_managed_container_is_never_removed_by_default(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            thread = make_thread(deleted=True)
            snapshot = make_snapshot([thread])
            inv = inventory(
                containers=[
                    container(
                        "c1",
                        state="running",
                        labels=managed_labels(kind="container", **{"io.t3code.task": thread.id}),
                    )
                ]
            )
            decisions = plan_containers(context(config, snapshot), inv)
            self.assertEqual(decisions[0].outcome, "kept")
            self.assertIn("running", decisions[0].reason)

    def test_postgres_and_redis_data_volumes_are_report_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            thread = make_thread(deleted=True)
            snapshot = make_snapshot([thread])
            registry = Registry.load(config.registry_path)
            for index, kind in enumerate(("postgres:16", "redis")):
                ownership = volume_ownership(f"data-{index}", thread.id)
                ownership.role = "data"
                registry.put("volume", f"data-{index}", ownership)
            inv = inventory(
                volumes=[
                    volume("data-0", content_kind="postgres:16"),
                    volume("data-1", content_kind="redis"),
                ]
            )
            decisions = plan_volumes(context(config, snapshot, registry), inv)
            self.assertEqual(len(decisions), 2)
            self.assertTrue(all(decision.outcome == "kept" for decision in decisions))
            self.assertTrue(all("report-only" in d.reason and not d.action for d in decisions))

    def test_unknown_volume_uses_data_volume_protection(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            thread = make_thread(deleted=True)
            snapshot = make_snapshot([thread])
            labels = managed_labels(**{"io.t3code.task": thread.id})
            inv = inventory(
                volumes=[volume("v1", labels=labels, content_kind="unknown")]
            )
            decisions = plan_volumes(context(config, snapshot), inv)
            self.assertEqual(decisions[0].outcome, "kept")
            self.assertIn("data volume", decisions[0].reason)

    def test_data_volume_retention_is_longer_than_ordinary_volume(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            config.retention.volume_days = 7
            config.retention.data_volume_days = 14
            thread = make_thread(deleted=True)
            snapshot = make_snapshot([thread])
            registry = Registry.load(config.registry_path)
            ownership = volume_ownership(
                "v1", thread.id, created=NOW - timedelta(days=10)
            )
            ownership.role = "data"
            registry.put("volume", "v1", ownership)
            decisions = plan_volumes(
                context(config, snapshot, registry),
                inventory(volumes=[volume("v1", created=NOW - timedelta(days=10), content_kind="redis")]),
            )
            self.assertEqual(decisions[0].outcome, "kept")
            self.assertIn("retention is 14", decisions[0].reason)

    def test_unknown_creation_time_protects_resource(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            thread = make_thread(deleted=True)
            snapshot = make_snapshot([thread])
            inv = inventory(
                volumes=[volume("v1", created=None, labels=managed_labels(**{"io.t3code.task": thread.id}))]
            )
            decisions = plan_volumes(context(config, snapshot), inv)
            self.assertEqual(decisions[0].outcome, "kept")
            self.assertIn("unknown", decisions[0].reason)

    def test_uncommitted_worktree_is_protected(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            path = str(Path(tmp) / "worktrees" / "wt")
            Path(path).mkdir(parents=True)
            thread = make_thread(worktree=path)
            snapshot = make_snapshot([thread])
            audit = WorktreeAudit(
                states={
                    path: WorktreeState(
                        path=path,
                        exists=True,
                        is_git_worktree=True,
                        dirty=True,
                        dirty_reason="uncommitted changes (2 paths)",
                        thread_ids=(thread.id,),
                        active_thread_ids=(),
                        referenced=True,
                        mtime=NOW,
                        size_bytes=10,
                    )
                }
            )
            decisions = plan_worktrees(config, audit, snapshot, NOW)
            self.assertEqual(decisions[0].outcome, "kept")
            self.assertIn("uncommitted", decisions[0].reason)

    def test_missing_worktree_is_reported_and_data_is_not_orphaned(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            path = str(Path(tmp) / "worktrees" / "gone")
            thread = make_thread(worktree=path, deleted=True)
            snapshot = make_snapshot([thread])
            audit = WorktreeAudit(
                states={
                    path: WorktreeState(
                        path=path,
                        exists=False,
                        is_git_worktree=False,
                        dirty=False,
                        dirty_reason="missing",
                        thread_ids=(thread.id,),
                        active_thread_ids=(),
                        referenced=True,
                        mtime=None,
                        size_bytes=0,
                    )
                }
            )
            decisions = plan_worktrees(config, audit, snapshot, NOW)
            self.assertEqual(decisions[0].outcome, "kept")
            self.assertIn("missing", decisions[0].reason)

    def test_orphan_worktree_retention_and_report_mode(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            path = str(Path(tmp) / "worktrees" / "orphan")
            audit = WorktreeAudit(
                states={
                    path: WorktreeState(
                        path=path,
                        exists=True,
                        is_git_worktree=True,
                        dirty=False,
                        dirty_reason="clean",
                        thread_ids=(),
                        active_thread_ids=(),
                        referenced=False,
                        mtime=NOW - timedelta(days=1),
                        size_bytes=10,
                    )
                }
            )
            decisions = plan_worktrees(config, audit, make_snapshot(), NOW)
            self.assertEqual(decisions[0].outcome, "kept")
            self.assertIn("retention", decisions[0].reason)

            audit.states[path].mtime = NOW - timedelta(days=30)
            decisions = plan_worktrees(config, audit, make_snapshot(), NOW)
            self.assertEqual(decisions[0].outcome, "kept")
            self.assertIn("report-only in both this tool and T3's built-in cleanup", decisions[0].reason)

            config.safety.worktree_mode = "delete-orphans"
            decisions = plan_worktrees(config, audit, make_snapshot(), NOW)
            self.assertEqual(decisions[0].outcome, "kept")
            self.assertFalse(decisions[0].action)
            with self.assertRaisesRegex(ConfigError, "worktree_mode"):
                config.validate()

    def test_orphan_scratch_respects_retention(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            orphan = Path(config.paths.scratch_dir) / "leftover"
            orphan.mkdir()
            decisions = audit_scratch(config, make_snapshot())
            self.assertEqual(decisions[0].outcome, "kept")

    def test_scratch_containing_live_session_cwd_is_not_an_orphan(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            active = Path(config.paths.scratch_dir) / "session"
            nested = active / "nested"
            nested.mkdir(parents=True)
            orphan = Path(config.paths.scratch_dir) / "orphan"
            orphan.mkdir()
            for folder in (active, orphan):
                os.utime(folder, (OLD.timestamp(), OLD.timestamp()))
            state = make_snapshot([make_thread(cwd=str(nested))])
            entries = {entry.name: entry for entry in audit_scratch(config, state)}
            protected = entries[str(active)]
            self.assertEqual(protected.outcome, "kept")
            self.assertIn("live session", protected.reason)
            self.assertFalse(protected.metadata.get("reportOnly"))
            self.assertIs(entries[str(orphan)].metadata["reportOnly"], True)
            self.assertTrue(all(not entry.action for entry in entries.values()))

    def test_image_removal_requires_aggressive_level(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            thread = make_thread(deleted=True)
            snapshot = make_snapshot([thread])
            inv = inventory(
                images=[
                    DockerImage(
                        "sha256:1",
                        "old",
                        "latest",
                        managed_labels(kind="image", **{"io.t3code.task": thread.id}),
                        OLD,
                        1000,
                        (),
                        False,
                    )
                ]
            )
            routine = plan_images(context(config, snapshot, level="routine"), inv)
            self.assertEqual(routine[0].outcome, "kept")
            aggressive = plan_images(context(config, snapshot, level="aggressive"), inv)
            self.assertEqual(aggressive[0].outcome, "planned")

    def test_build_cache_prune_levels(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            config.safety.build_cache_prune = True
            snapshot = make_snapshot()
            routine = plan_build_cache(context(config, snapshot, level="routine"))
            critical = plan_build_cache(context(config, snapshot, level="critical"))
            self.assertIn("until=72h", routine[0].action)
            self.assertIn("until=6h", critical[0].action)


class CacheTests(unittest.TestCase):
    def test_native_cache_commands_are_preferred(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            config.caches.enabled = True
            for key in ("npm", "uv", "pnpm", "playwright", "corepack"):
                path = Path(getattr(config.paths, f"{key}_cache" if key != "pnpm" else "pnpm_store"))
                path.mkdir(parents=True)
                (path / "file").write_text("x")
            scan = CacheScan(
                entries=[
                    CacheUsage("npm", config.paths.npm_cache, 10, True),
                    CacheUsage("uv", config.paths.uv_cache, 10, True),
                    CacheUsage("pnpm", config.paths.pnpm_store, 10, True),
                ]
            )
            decisions = plan_caches(config, scan, "routine")
            actions = {decision.name: decision.action for decision in decisions}
            self.assertTrue(actions[config.paths.npm_cache].startswith("cmd:npm cache verify"))
            self.assertTrue(actions[config.paths.uv_cache].startswith("cmd:uv cache prune"))
            self.assertTrue(actions[config.paths.pnpm_store].startswith("cmd:pnpm store prune"))

    def test_cache_cleanup_is_disabled_by_default(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            scan = CacheScan(entries=[CacheUsage("npm", config.paths.npm_cache, 10, True)])
            self.assertEqual(plan_caches(config, scan, "critical"), [])

    def test_playwright_referenced_revisions_are_protected(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            config.caches.enabled = True
            project = Path(tmp) / "repo"
            manifest = project / "node_modules" / "playwright-core" / "browsers.json"
            manifest.parent.mkdir(parents=True)
            manifest.write_text(json.dumps({"browsers": [{"name": "chromium", "revision": 1255}]}))
            snapshot = make_snapshot([], projects=[Project("p", "p", str(project))])
            cache = Path(config.paths.playwright_cache)
            (cache / "chromium-1255").mkdir(parents=True)
            (cache / "firefox-9999").mkdir()
            old = (NOW - timedelta(days=365)).timestamp()
            os.utime(cache / "firefox-9999", (old, old))
            scan = scan_caches(config, snapshot)
            decisions = plan_caches(config, scan, "critical")
            by_name = {Path(decision.name).name: decision for decision in decisions}
            self.assertEqual(by_name["chromium-1255"].outcome, "kept")
            self.assertEqual(by_name["firefox-9999"].outcome, "kept")
            self.assertTrue(by_name["firefox-9999"].metadata["reportOnly"])

    def test_playwright_unreadable_manifest_protects_everything(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            config.caches.enabled = True
            project = Path(tmp) / "repo"
            manifest = project / "node_modules" / "playwright-core" / "browsers.json"
            manifest.parent.mkdir(parents=True)
            manifest.write_text("{not json")
            snapshot = make_snapshot([], projects=[Project("p", "p", str(project))])
            cache = Path(config.paths.playwright_cache)
            (cache / "chromium-1").mkdir(parents=True)
            scan = scan_caches(config, snapshot)
            self.assertEqual(scan.playwright_referenced, set())
            decisions = plan_caches(config, scan, "critical")
            by_name = {Path(decision.name).name: decision for decision in decisions}
            self.assertIn("chromium-1", by_name)
            self.assertEqual(by_name["chromium-1"].outcome, "kept")


    def test_npm_playwright_manifest_is_resolved_from_nested_dependency(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp) / "repo"
            package = project / "node_modules" / "playwright"
            core = package / "node_modules" / "playwright-core"
            core.mkdir(parents=True)
            (core / "browsers.json").write_text(
                json.dumps({"browsers": [{"name": "chromium", "revision": 1255}]})
            )
            snapshot = make_snapshot([], projects=[Project("p", "p", str(project))])
            self.assertEqual(
                playwright_referenced_dirs(snapshot), {"chromium-1255"}
            )

    def test_pnpm_playwright_manifest_is_resolved_from_sibling_dependency(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp) / "repo"
            store = project / "node_modules" / ".pnpm"
            package = store / "playwright@1.0.0" / "node_modules" / "playwright"
            package.mkdir(parents=True)
            core = store / "playwright-core@1.0.0" / "node_modules" / "playwright-core"
            core.mkdir(parents=True)
            (core / "browsers.json").write_text(
                json.dumps({"browsers": [{"name": "chromium", "revision": 1255}]})
            )
            (package.parent / "playwright-core").symlink_to(core, target_is_directory=True)
            (project / "node_modules" / "playwright").symlink_to(package, target_is_directory=True)
            snapshot = make_snapshot([], projects=[Project("p", "p", str(project))])
            self.assertEqual(playwright_referenced_dirs(snapshot), {"chromium-1255"})

    def test_playwright_unreadable_workspace_invalidates_other_manifest_references(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = make_config(root)
            config.caches.enabled = True
            readable = root / "a-readable"
            blocked = root / "z-blocked"
            manifest = readable / "node_modules" / "playwright-core" / "browsers.json"
            manifest.parent.mkdir(parents=True)
            manifest.write_text('{"browsers":[{"name":"chromium","revision":1255}]}')
            snapshot = make_snapshot(projects=[Project("1", "1", str(readable)), Project("2", "2", str(blocked))])
            lstat = Path.lstat

            def inspect(path):
                if blocked in path.parents:
                    raise PermissionError("protected workspace")
                return lstat(path)

            with mock.patch.object(Path, "lstat", inspect):
                scan = scan_caches(config, snapshot)
            self.assertEqual(scan.playwright_referenced, set())
            self.assertTrue(any("protected workspace" in w for w in scan.warnings))

    def test_playwright_fifo_manifest_is_not_read(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = make_config(root)
            manifest = root / "node_modules" / "playwright-core" / "browsers.json"
            manifest.parent.mkdir(parents=True)
            os.mkfifo(manifest)
            snapshot = make_snapshot(projects=[Project("p", "p", str(root))])
            scanned = scan_caches(config, snapshot)
            self.assertEqual(scanned.playwright_referenced, set())
            self.assertTrue(any("not a regular file" in w for w in scanned.warnings))

    def test_installed_playwright_without_manifest_protects_every_browser(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp) / "repo"
            (project / "node_modules" / "playwright").mkdir(parents=True)
            snapshot = make_snapshot([], projects=[Project("p", "p", str(project))])
            self.assertEqual(playwright_referenced_dirs(snapshot), set())

    def test_invalid_playwright_browser_record_protects_every_browser(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp) / "repo"
            manifest = project / "node_modules" / "playwright-core" / "browsers.json"
            manifest.parent.mkdir(parents=True)
            manifest.write_text(
                json.dumps({"browsers": [{"name": ["chromium"], "revision": 1255}]})
            )
            snapshot = make_snapshot([], projects=[Project("p", "p", str(project))])
            self.assertEqual(playwright_referenced_dirs(snapshot), set())

    def test_unusable_playwright_cache_path_does_not_abort_the_scan(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            config.caches.enabled = True
            cache = Path(config.paths.playwright_cache)
            cache.parent.mkdir(parents=True, exist_ok=True)
            cache.write_text("not a directory")
            scan = scan_caches(config, make_snapshot(), include_sizes=False)
            self.assertTrue(
                any("not a directory" in warning for warning in scan.warnings)
            )
            self.assertTrue(any(entry.name == "playwright" for entry in scan.entries))

class ThresholdTests(unittest.TestCase):
    def test_threshold_levels(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            total = 100 * 1024**3
            for percent, expected in ((60, "none"), (71, "warning"), (76, "routine"), (86, "aggressive"), (91, "critical")):
                snap = StorageSnapshot(
                    mount="/",
                    total_bytes=total,
                    used_bytes=int(total * percent / 100),
                    available_bytes=int(total * (100 - percent) / 100),
                    used_percent=percent,
                )
                self.assertEqual(evaluate(config, snap).level, expected)
                self.assertEqual(
                    evaluate(config, snap).should_cleanup,
                    expected in {"routine", "aggressive", "critical"},
                )


class StubRunner:
    """Minimal Docker CLI stub that can fail selected commands.

    Exact commands can be mapped to canned stdout so tests can exercise the
    inspect parsing paths without touching a real Docker daemon.
    """

    def __init__(self, fail_commands=(), outputs=None):
        self.timeout = 1
        self.fail_commands = {tuple(command) for command in fail_commands}
        self.outputs = {tuple(command): text for command, text in (outputs or {}).items()}
        self.commands: list[list[str]] = []

    def run(self, args, timeout=None, check=False):
        argv = [str(a) for a in args]
        self.commands.append(argv)
        if tuple(argv) in self.fail_commands:
            return CommandResult(argv, 1, "", "simulated listing failure")
        if tuple(argv) in self.outputs:
            return CommandResult(argv, 0, self.outputs[tuple(argv)], "")
        if argv[:2] == ["docker", "version"]:
            return CommandResult(argv, 0, "24.0.0\n", "")
        return CommandResult(argv, 0, "", "")


class FakeDockerClient:
    """Test double matched to the DockerClient surface used by the executor."""

    inventory_data = DockerInventory()
    after_stop_inventory = None
    calls: list[tuple[str, str]] = []
    fail: set[str] = set()

    def __init__(self, runner=None):
        pass

    def inventory(self, measure_volumes=True, *, probe_volumes=True):
        return self.inventory_data

    def _result(self, action: str, target: str, extra: dict | None = None) -> CommandResult:
        self.calls.append((action, target))
        if action in self.fail:
            return CommandResult(["docker", action], 1, "", "simulated failure")
        if extra and extra.get("fail"):
            return CommandResult(["docker", action], 1, "", "simulated failure")
        return CommandResult(["docker", action], 0, target, "")

    def stop_container(self, target, timeout=15):
        result = self._result("stop", target)
        if self.after_stop_inventory is not None:
            self.inventory_data = self.after_stop_inventory
        else:
            for container in self.inventory_data.containers:
                if container.id == target or container.name == target:
                    container.state = "exited"
                    container.status = "exited"
        return result

    def remove_container(self, target):
        return self._result("rm", target)

    def remove_volume(self, target):
        return self._result("volume-rm", target)

    def remove_network(self, target):
        return self._result("network-rm", target)

    def remove_image(self, target):
        return self._result("image-rm", target)


class ExecutorTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.config = make_config(self.root)
        # Force the routine cleanup branch regardless of the real filesystem usage
        # in CI; the explicit low-pressure test overrides this with a patched evaluate.
        self.config.storage.warning_percent = 0
        self.config.storage.routine_percent = 0
        self.config.storage.aggressive_percent = 101
        self.config.storage.critical_percent = 102
        self.config.storage.min_free_gib = 0.0
        self.client = FakeDockerClient
        self.client.inventory_data = inventory()
        self.client.after_stop_inventory = None
        self.client.calls = []
        self.client.fail = set()

    def tearDown(self):
        self.tmp.cleanup()

    def _state_file(self, deleted: bool = True) -> None:
        make_state(self.root, deleted=deleted)

    def _run(self, **kwargs):
        with mock.patch("t3lifecycle.executor.DockerClient", self.client):
            return run_cleanup(self.config, mode="manual", **kwargs)

    def test_dry_run_never_executes_and_keeps_planned_entries(self):
        self._state_file()
        labels = managed_labels(kind="container", **{"io.t3code.task": "thread-1"})
        self.client.inventory_data = inventory(containers=[container("c1", labels=labels)])
        result = self._run(dry_run=True)
        self.assertEqual(self.client.calls, [])
        entry = next(d for d in result.report.decisions if d.kind == "container")
        self.assertEqual(entry.outcome, "planned")
        self.assertIn("[dry-run]", entry.reason)
        self.assertFalse((self.config.state_path / "latest.json").exists())

    def test_auto_disabled_persists_reports_and_alerts_in_both_dry_run_modes(self):
        self._state_file()
        self.config.storage.auto_cleanup = False
        self.config.alerts.command = "mock-alert"
        self.config.alerts.critical_cooldown_minutes = 0
        labels = managed_labels(kind="container", **{"io.t3code.task": "thread-1"})
        self.client.inventory_data = inventory(containers=[container("c1", labels=labels)])
        pressure = StorageSnapshot("/", 100, 95, 5, 95.0)
        self.config.storage.aggressive_percent = 85
        self.config.storage.critical_percent = 90
        args = argparse.Namespace(json=False, no_docker=False, no_caches=True, no_sizes=True)
        with mock.patch("t3lifecycle.cli._load", return_value=self.config), \
             mock.patch("t3lifecycle.cli.snapshot", return_value=pressure), \
             mock.patch("t3lifecycle.executor.snapshot", return_value=pressure), \
             mock.patch("t3lifecycle.executor.DockerClient", self.client), \
             mock.patch("t3lifecycle.reporting.subprocess.run", return_value=mock.Mock(returncode=0)) as alert:
            for dry_run in (False, True):
                with self.subTest(dry_run=dry_run), mock.patch("sys.stdout", new_callable=io.StringIO) as out:
                    self.config.safety.dry_run = dry_run
                    alert.reset_mock()
                    latest = self.config.state_path / "latest.json"
                    latest.unlink(missing_ok=True)
                    self.assertEqual(cmd_auto(args), 0)
                    alert.assert_called_once()
                    self.assertEqual(alert.call_args.args[0], "mock-alert")
                    self.assertIn("critical", alert.call_args.kwargs["input"])
                    self.assertIn("automatic (report-only)", out.getvalue())
                    self.assertIn("automatic cleanup disabled", out.getvalue())
                    saved = json.loads(latest.read_text())
                    self.assertIs(saved["dryRun"], dry_run)
                    entry, = saved["entries"]
                    self.assertEqual(entry["outcome"], "kept")
                    self.assertIn("not executed", entry["reason"])
                    self.assertEqual(saved["counts"]["planned"], 0)
                    self.assertEqual(self.client.calls, [])
        manual = self._run(dry_run=False)
        self.assertEqual(self.client.calls, [("rm", "id-c1")])
        self.assertIn("only automatic cleanup is disabled", format_summary(manual.report))
        self.assertNotIn("only reporting", format_summary(manual.report))

    def test_cache_listing_failure_keeps_cache_and_persists_warning(self):
        self.config.caches.enabled = True
        playwright = Path(self.config.paths.playwright_cache)
        playwright.mkdir(parents=True)
        npm = Path(self.config.paths.npm_cache)
        npm.mkdir(parents=True)
        project = self.root / "repo"
        manifest = project / "node_modules" / "playwright-core" / "browsers.json"
        manifest.parent.mkdir(parents=True)
        manifest.write_text('{"browsers":[{"name":"chromium","revision":1255}]}')
        active = make_snapshot(projects=[Project("p", "p", str(project))])
        real_iterdir = Path.iterdir

        def inaccessible(path):
            if path == playwright:
                raise PermissionError("directory is unreadable")
            yield from real_iterdir(path)

        with mock.patch.object(Path, "iterdir", inaccessible), \
             mock.patch("t3lifecycle.executor.load_t3_snapshot", return_value=active):
            result = self._run(dry_run=False, docker=False, runner=StubRunner(), include_sizes=False)
        self.assertEqual(result.plan.caches.playwright_referenced, {"chromium-1255"})
        decision = next(d for d in result.report.decisions if d.name == str(playwright))
        self.assertEqual(decision.outcome, "kept")
        self.assertFalse(decision.action)
        self.assertTrue(any(d.name == str(npm) and d.outcome == "removed" for d in result.report.decisions))
        saved = json.loads((self.config.state_path / "latest.json").read_text())
        warning, = [w for w in saved["warnings"] if "could not list Playwright cache" in w]
        self.assertIn(warning, saved["inventory"]["warnings"])
        self.assertIn(warning, format_summary(result.report))

    def test_invalid_utf8_registry_blocks_docker_cleanup_and_prune(self):
        self._state_file()
        self.config.safety.build_cache_prune = True
        labels = managed_labels(kind="container", **{"io.t3code.task": "thread-1"})
        self.client.inventory_data = inventory(containers=[container("c1", labels=labels)])
        self.config.registry_path.write_bytes(b"\xff")
        runner = StubRunner()
        result = self._run(dry_run=False, runner=runner)
        self.assertTrue(result.plan.registry.load_failed)
        self.assertFalse(any(d.kind == "build-cache" for d in result.report.decisions))
        self.assertFalse(self.client.calls)
        self.assertFalse(runner.commands)
        self.assertEqual(self.config.registry_path.read_bytes(), b"\xff")
        saved = json.loads((self.config.state_path / "latest.json").read_text())
        self.assertTrue(any("could not read ownership registry" in w for w in saved["warnings"]))
        decision, = plan_build_cache(context(self.config, load_t3_snapshot(self.config), Registry(self.config.registry_path)))
        plan = mock.Mock(warnings=[], docker_ok=True)
        _execute_one(self.config, runner, plan, mock.Mock(), decision)
        self.assertEqual(decision.outcome, "kept")
        self.assertFalse(plan.docker_ok)
        self.assertTrue(plan.warnings)
        self.assertFalse(runner.commands)

    def test_completion_removes_stopped_container(self):
        self._state_file()
        thread_id = "thread-1"
        self.client.inventory_data = inventory(
            containers=[
                container("c1", labels=managed_labels(kind="container", **{"io.t3code.task": thread_id}))
            ]
        )
        result = self._run(dry_run=False)
        self.assertIn(("rm", "id-c1"), self.client.calls)
        entry = next(d for d in result.report.decisions if d.kind == "container")
        self.assertEqual(entry.outcome, "removed")
        self.assertTrue((self.config.state_path / "latest.json").exists())
        journal = (self.config.state_path / "actions.ndjson").read_text().strip()
        self.assertIn("remove-container", journal)

    def test_failure_is_recorded_without_stopping_other_actions(self):
        self._state_file()
        thread_id = "thread-1"
        self.client.fail = {"network-rm"}
        self.client.inventory_data = inventory(
            containers=[
                container("c1", labels=managed_labels(kind="container", **{"io.t3code.task": thread_id}))
            ],
            networks=[
                DockerNetwork(
                    id="net-n1",
                    name="n1",
                    driver="bridge",
                    labels=managed_labels(kind="network", **{"io.t3code.task": thread_id}),
                    created_at=OLD,
                )
            ],
        )
        result = self._run(dry_run=False)
        entries = {d.name: d for d in result.report.decisions}
        self.assertEqual(entries["c1"].outcome, "removed")
        self.assertEqual(entries["n1"].outcome, "failed")
        self.assertTrue(result.report.errors)

    def test_interruption_keeps_resource_when_task_becomes_active(self):
        self._state_file(deleted=True)
        thread_id = "thread-1"
        labels = managed_labels(kind="container", **{"io.t3code.task": thread_id})
        self.client.inventory_data = inventory(containers=[container("c1", labels=labels)])


        from t3lifecycle.t3state import load_t3_snapshot

        planned_snapshot = load_t3_snapshot(self.config)
        active_snapshot = load_t3_snapshot(self.config)
        active_snapshot.active_thread_ids = {thread_id}
        with mock.patch(
            "t3lifecycle.executor.load_t3_snapshot",
            side_effect=[planned_snapshot, active_snapshot],
        ):
            result = self._run(dry_run=False)
        entry = next(d for d in result.report.decisions if d.kind == "container")
        self.assertEqual(entry.outcome, "kept")
        self.assertIn("no longer verifiably retired", entry.reason)
        self.assertEqual(self.client.calls, [])

    def test_unowned_volume_is_reported_not_removed(self):
        self._state_file()
        self.client.inventory_data = inventory(volumes=[volume("anon", anonymous=True)])
        result = self._run(dry_run=False)
        entry = next(d for d in result.report.decisions if d.kind == "volume")
        self.assertEqual(entry.outcome, "kept")
        self.assertEqual(self.client.calls, [])

    def test_executor_skips_docker_deletion_when_state_refresh_fails(self):
        self._state_file()
        thread_id = "thread-1"
        labels = managed_labels(kind="container", **{"io.t3code.task": thread_id})
        self.client.inventory_data = inventory(containers=[container("c1", labels=labels)])
        planned = load_t3_snapshot(self.config)
        unavailable = T3Snapshot(available=False, complete=False, database="gone")
        with mock.patch(
            "t3lifecycle.executor.load_t3_snapshot",
            side_effect=[planned, unavailable],
        ):
            result = self._run(dry_run=False)
        entry = next(d for d in result.report.decisions if d.kind == "container")
        self.assertEqual(entry.outcome, "kept")
        self.assertIn("could not be verified", entry.reason)
        self.assertEqual(self.client.calls, [])


    def test_running_container_of_retired_task_is_stopped_when_enabled(self):
        self._state_file()
        thread_id = "thread-1"
        self.config.safety.stop_retired_running_containers = True
        self.client.inventory_data = inventory(
            containers=[
                container(
                    "c1",
                    state="running",
                    labels=managed_labels(kind="container", **{"io.t3code.task": thread_id}),
                )
            ]
        )
        result = self._run(dry_run=False)
        self.assertIn(("stop", "id-c1"), self.client.calls)
        self.assertIn(("rm", "id-c1"), self.client.calls)
        entry = next(d for d in result.report.decisions if d.kind == "container")
        self.assertEqual(entry.outcome, "removed")



    def test_orphan_worktree_without_git_link_is_not_planned_for_deletion(self):
        path = str(self.root / "worktrees" / "copy")
        audit = WorktreeAudit(
            states={
                path: WorktreeState(
                    path=path,
                    exists=True,
                    is_git_worktree=False,
                    dirty=False,
                    dirty_reason="clean",
                    thread_ids=(),
                    active_thread_ids=(),
                    referenced=False,
                    mtime=NOW - timedelta(days=30),
                    size_bytes=10,
                )
            }
        )
        self.config.safety.worktree_mode = "delete-orphans"
        decisions = plan_worktrees(
            self.config, audit, make_snapshot(), NOW
        )
        self.assertEqual(decisions[0].outcome, "kept")
        self.assertIn("linked git worktree", decisions[0].reason)

    def test_incomplete_docker_inventory_disables_all_docker_actions(self):
        self._state_file()
        thread_id = "thread-1"
        registry = Registry.load(self.config.registry_path)
        registry.put("volume", "v1", volume_ownership("v1", thread_id))
        registry.save()
        self.client.inventory_data = inventory(
            volumes=[volume("v1")],
            errors=["could not list containers (docker ps -aq): boom"],
        )
        result = self._run(dry_run=False)
        self.assertFalse(
            any(d.kind in {"container", "volume", "network", "image"} for d in result.report.decisions)
        )
        self.assertTrue(
            any("Docker inventory is incomplete" in warning for warning in result.report.warnings)
        )
        self.assertEqual(self.client.calls, [])

    def test_volume_removal_fails_closed_when_delete_cannot_be_bound(self):
        self._state_file()
        thread_id = "thread-1"
        registry = Registry.load(self.config.registry_path)
        registry.put("volume", "v1", volume_ownership("v1", thread_id))
        registry.save()
        self.client.inventory_data = inventory(volumes=[volume("v1")])
        result = self._run(dry_run=False)
        entry = next(d for d in result.report.decisions if d.kind == "volume")
        self.assertEqual(entry.outcome, "kept")
        self.assertIn("report-only", entry.reason)
        self.assertFalse(entry.action)
        self.assertFalse(any(call[0] == "volume-rm" for call in self.client.calls))


    def test_successful_stop_is_journaled_even_when_removal_is_skipped(self):
        self._state_file()
        thread_id = "thread-1"
        self.config.safety.stop_retired_running_containers = True
        labels = managed_labels(kind="container", **{"io.t3code.task": thread_id})
        self.client.inventory_data = inventory(
            containers=[container("c1", state="running", labels=labels)]
        )
        self.client.after_stop_inventory = inventory(
            containers=[container("c1", state="exited", labels=labels, created=NOW)]
        )
        result = self._run(dry_run=False)
        self.assertIn(("stop", "id-c1"), self.client.calls)
        self.assertNotIn(("rm", "id-c1"), self.client.calls)
        entry = next(d for d in result.report.decisions if d.kind == "container")
        self.assertEqual(entry.outcome, "kept")
        self.assertIn("operator action", entry.reason)
        journal = [
            json.loads(line)
            for line in (self.config.state_path / "actions.ndjson").read_text().splitlines()
        ]
        self.assertTrue(any(item["name"] == "c1" and item["stopped"] for item in journal))

    def test_apply_time_refresh_warning_is_merged_into_the_report(self):
        self._state_file()
        thread_id = "thread-1"
        self.client.inventory_data = inventory(
            containers=[
                container(
                    "c1",
                    labels=managed_labels(kind="container", **{"io.t3code.task": thread_id}),
                )
            ]
        )
        real_load = load_t3_snapshot
        calls = 0

        def flaky_load(config):
            nonlocal calls
            calls += 1
            if calls == 1:
                return real_load(config)
            raise OSError("state read failed during apply")

        with mock.patch(
            "t3lifecycle.executor.load_t3_snapshot", side_effect=flaky_load
        ), mock.patch("t3lifecycle.executor.DockerClient", self.client):
            result = run_cleanup(self.config, mode="manual", dry_run=False)
        self.assertTrue(
            any("could not refresh T3 state" in warning for warning in result.report.warnings)
        )
        self.assertTrue(
            any("could not refresh T3 state" in warning for warning in result.report.inventory["warnings"])
        )
        entry = next(d for d in result.report.decisions if d.kind == "container")
        self.assertEqual(entry.outcome, "kept")

    def test_unowned_volume_count_uses_the_configured_ownership_resolver(self):
        self.config.labels.prefix = "com.example"
        labels = LabelSet(
            {
                "com.example.managed": "TRUE",
                "com.example.owner": "t3code",
                "com.example.resource": "volume",
                "com.example.task": "thread-1",
                "com.example.state": "retired",
            }
        )
        summary = _inventory_summary(
            inventory(volumes=[volume("v1", labels=labels)]),
            Registry.load(self.config.registry_path),
            self.config,
        )
        self.assertEqual(summary["unownedVolumes"], 0)

    def test_post_stop_revalidates_container_identity(self):
        self._state_file()
        thread_id = "thread-1"
        self.config.safety.stop_retired_running_containers = True
        labels = managed_labels(kind="container", **{"io.t3code.task": thread_id})
        self.client.inventory_data = inventory(
            containers=[container("c1", state="running", labels=labels)]
        )
        self.client.after_stop_inventory = inventory(
            containers=[container("c1", state="exited", labels=labels, created=NOW)]
        )
        result = self._run(dry_run=False)
        self.assertIn(("stop", "id-c1"), self.client.calls)
        self.assertNotIn(("rm", "id-c1"), self.client.calls)
        entry = next(d for d in result.report.decisions if d.kind == "container")
        self.assertEqual(entry.outcome, "kept")
        self.assertIn("identity changed", entry.reason)

    def test_post_stop_revalidates_container_ownership(self):
        self._state_file()
        thread_id = "thread-1"
        self.config.safety.stop_retired_running_containers = True
        labels = managed_labels(kind="container", **{"io.t3code.task": thread_id})
        changed = managed_labels(
            kind="container",
            **{"io.t3code.task": thread_id, "io.t3code.state": "active"},
        )
        self.client.inventory_data = inventory(
            containers=[container("c1", state="running", labels=labels)]
        )
        self.client.after_stop_inventory = inventory(
            containers=[container("c1", state="exited", labels=changed)]
        )
        result = self._run(dry_run=False)
        self.assertIn(("stop", "id-c1"), self.client.calls)
        self.assertNotIn(("rm", "id-c1"), self.client.calls)
        entry = next(d for d in result.report.decisions if d.kind == "container")
        self.assertEqual(entry.outcome, "kept")
        self.assertIn("ownership is no longer valid", entry.reason)

    def test_running_container_retention_is_rechecked_before_stop(self):
        self._state_file()
        thread_id = "thread-1"
        self.config.safety.stop_retired_running_containers = True
        labels = managed_labels(kind="container", **{"io.t3code.task": thread_id})
        self.client.inventory_data = inventory(
            containers=[container("c1", state="running", labels=labels)]
        )
        with mock.patch(
            "t3lifecycle.executor._age_too_young",
            return_value="age is below retention",
        ):
            result = self._run(dry_run=False)
        self.assertNotIn(("stop", "id-c1"), self.client.calls)
        entry = next(d for d in result.report.decisions if d.kind == "container")
        self.assertEqual(entry.outcome, "kept")
        self.assertIn("no longer meets retention", entry.reason)

    def test_t3_state_is_read_after_the_docker_inventory(self):
        self._state_file()
        self.config.safety.build_cache_prune = False
        thread_id = "thread-1"
        labels = managed_labels(kind="container", **{"io.t3code.task": thread_id})
        self.client.inventory_data = inventory(containers=[container("c1", labels=labels)])
        order: list[str] = []

        def recording_inventory(measure_volumes=True, *, probe_volumes=True):
            order.append("inventory" if probe_volumes else "revalidation inventory")
            return self.client.inventory_data

        real_load = load_t3_snapshot

        def recording_load(config):
            order.append("state")
            return real_load(config)

        with mock.patch.object(
            self.client, "inventory", side_effect=recording_inventory
        ), mock.patch(
            "t3lifecycle.executor.load_t3_snapshot", side_effect=recording_load
        ):
            self._run(dry_run=False)
        # The final apply-time pair must be Docker inventory, then fresh T3 state.
        self.assertIn("inventory", order[:-2])
        self.assertEqual(order[-2:], ["revalidation inventory", "state"])

    def test_below_threshold_does_not_execute_planned_actions(self):
        self._state_file()
        thread_id = "thread-1"
        self.client.inventory_data = inventory(
            containers=[
                container("c1", labels=managed_labels(kind="container", **{"io.t3code.task": thread_id}))
            ]
        )
        # Force a simulated low-usage filesystem by patching the threshold evaluation
        # through the storage check mount: use a fake snapshot instead.
        with mock.patch(
            "t3lifecycle.executor.evaluate",
            return_value=mock.Mock(
                level="none",
                used_percent=10.0,
                reason="below warning",
                should_cleanup=False,
                aggressive=False,
                critical=False,
            ),
        ):
            result = self._run(dry_run=False)
        entry = next(d for d in result.report.decisions if d.kind == "container")
        self.assertEqual(entry.outcome, "kept")
        self.assertEqual(self.client.calls, [])



    def test_inventory_failure_latches_docker_actions_for_the_sweep(self):
        self._state_file()
        thread_id = "thread-1"
        labels = managed_labels(kind="container", **{"io.t3code.task": thread_id})
        self.client.inventory_data = inventory(
            containers=[container("c1", labels=labels), container("c2", labels=labels)]
        )

        base = self.client

        self.config.safety.build_cache_prune = True
        for raises in (False, True):
            class FlakyClient(base):
                reads = 0

                def inventory(self, measure_volumes=True, *, probe_volumes=True):
                    FlakyClient.reads += 1
                    if FlakyClient.reads == 2:
                        if raises:
                            raise UnicodeError("docker inspect output could not be decoded")
                        return inventory(errors=["docker inspect returned malformed JSON"])
                    return super().inventory(measure_volumes)

            with self.subTest(raises=raises), mock.patch("t3lifecycle.executor.DockerClient", FlakyClient):
                runner = StubRunner()
                result = run_cleanup(self.config, mode="manual", dry_run=False, runner=runner)
                entries = [d for d in result.report.decisions if d.kind in {"container", "build-cache"}]
                self.assertEqual(len(entries), 3)
                self.assertTrue(all(d.outcome == "kept" for d in entries))
                self.assertTrue(any("docker inspect" in w for w in result.report.warnings))
                self.assertEqual(FlakyClient.reads, 2)
                self.assertEqual(self.client.calls, [])
                self.assertFalse(any(cmd[:3] == ["docker", "builder", "prune"] for cmd in runner.commands))

    def test_journal_failure_does_not_prevent_report(self):
        self._state_file()
        thread_id = "thread-1"
        self.client.inventory_data = inventory(
            containers=[
                container("c1", labels=managed_labels(kind="container", **{"io.t3code.task": thread_id}))
            ]
        )
        with mock.patch(
            "t3lifecycle.executor.journal_decisions", side_effect=OSError("disk full")
        ):
            result = self._run(dry_run=False)
        self.assertTrue(any("action journal" in error for error in result.report.errors))
        self.assertTrue((self.config.state_path / "latest.json").exists())
        entry = next(d for d in result.report.decisions if d.kind == "container")
        self.assertEqual(entry.outcome, "removed")

    def test_pressure_drop_skips_previously_planned_actions(self):
        self._state_file()
        thread_id = "thread-1"
        self.client.inventory_data = inventory(
            containers=[
                container("c1", labels=managed_labels(kind="container", **{"io.t3code.task": thread_id}))
            ]
        )
        routine = mock.Mock(
            level="routine", used_percent=80.0, reason="routine",
            should_cleanup=True, aggressive=False, critical=False,
        )
        warning = mock.Mock(
            level="warning", used_percent=71.0, reason="warning",
            should_cleanup=False, aggressive=False, critical=False,
        )
        with mock.patch(
            "t3lifecycle.executor.evaluate", side_effect=[routine, warning]
        ):
            result = self._run(dry_run=False)
        entry = next(d for d in result.report.decisions if d.kind == "container")
        self.assertEqual(entry.outcome, "kept")
        self.assertIn("storage pressure fell", entry.reason)
        self.assertEqual(self.client.calls, [])


    def test_pressure_is_rechecked_before_each_action_in_non_routine_sweep(self):
        self._state_file()
        labels = managed_labels(kind="container", **{"io.t3code.task": "thread-1"})
        self.client.inventory_data = inventory(containers=[container("c1", labels=labels), container("c2", labels=labels)])
        self.config.storage.aggressive_percent = 85
        self.config.storage.critical_percent = 90
        critical = StorageSnapshot("/", 100, 95, 5, 95.0)
        routine = StorageSnapshot("/", 100, 80, 20, 80.0)
        with mock.patch("t3lifecycle.executor.snapshot", side_effect=[critical] * 3 + [routine] * 2):
            result = self._run(dry_run=False)
        self.assertEqual(self.client.calls, [("rm", "id-c1")])
        kept = next(d for d in result.report.decisions if d.name == "c2")
        self.assertEqual(kept.outcome, "kept")
        self.assertIn("storage pressure fell to routine", kept.reason)

    def test_pressure_drop_during_docker_revalidation_prevents_dispatch(self):
        self._state_file()
        self.config.storage.routine_percent = 75
        self.config.storage.aggressive_percent = 85
        self.config.storage.critical_percent = 90
        labels = managed_labels(kind="container", **{"io.t3code.task": "thread-1"})
        resources = inventory(containers=[container("c1", labels=labels)])
        low = StorageSnapshot("/", 100, 60, 40, 60.0)
        for used in (80, 95):
            current = StorageSnapshot("/", 100, used, 100 - used, used)

            def inspect(measure_volumes=True, *, probe_volumes=True):
                nonlocal current
                if not probe_volumes:
                    current = low
                return resources

            with self.subTest(used=used), \
                 mock.patch.object(self.client, "inventory", side_effect=inspect), \
                 mock.patch("t3lifecycle.executor.snapshot", side_effect=lambda _: current):
                result = self._run(dry_run=False)
                self.assertEqual(self.client.calls, [])
                entry = next(d for d in result.report.decisions if d.name == "c1")
                self.assertEqual(entry.outcome, "kept")
                self.assertIn("storage pressure fell", entry.reason)

    def test_no_sizes_skips_cache_walks_but_keeps_pressure_gate(self):
        self.config.storage.routine_percent = 75
        self.config.caches.enabled = True
        target = Path(self.config.paths.npm_cache)
        target.mkdir(parents=True)
        routine = StorageSnapshot("/", 100, 80, 20, 80.0)
        low = StorageSnapshot("/", 100, 60, 40, 60.0)
        for allowed in (True, False):
            current = routine if allowed else low
            runner = StubRunner()
            with self.subTest(allowed=allowed), \
                 mock.patch("t3lifecycle.caches.dir_size") as size, \
                 mock.patch("t3lifecycle.executor.snapshot", side_effect=[routine, routine, current, current]):
                result = self._run(dry_run=False, docker=False, include_sizes=False, runner=runner)
            size.assert_not_called()
            entry = next(d for d in result.report.decisions if d.name == str(target))
            self.assertEqual(entry.outcome, "removed" if allowed else "kept")
            self.assertEqual(entry.bytes, 0)
            self.assertEqual(result.report.reclaimed_bytes, 0)
            self.assertEqual(runner.commands, [["npm", "cache", "verify", "--cache", str(target)]] if allowed else [])

    def test_pressure_drop_during_cache_measurement_prevents_dispatch(self):
        self.config.storage.routine_percent = 75
        self.config.caches.enabled = True
        target = Path(self.config.paths.npm_cache)
        target.mkdir(parents=True)
        current = StorageSnapshot("/", 100, 80, 20, 80.0)

        walks = 0

        def measure(_):
            nonlocal current, walks
            walks += 1
            if walks == 2:  # The first walk is for planning.
                current = StorageSnapshot("/", 100, 60, 40, 60.0)
            return 100

        runner = StubRunner()
        with mock.patch("t3lifecycle.caches.dir_size", side_effect=measure), \
             mock.patch("t3lifecycle.executor.snapshot", side_effect=lambda _: current):
            result = self._run(dry_run=False, docker=False, runner=runner)
        entry = next(d for d in result.report.decisions if d.name == str(target))
        self.assertEqual(entry.outcome, "kept")
        self.assertIn("storage pressure fell", entry.reason)
        self.assertEqual(runner.commands, [])

    def test_pressure_drop_after_stop_is_visible_and_prevents_removal(self):
        self._state_file()
        self.config.storage.routine_percent = 75
        self.config.safety.stop_retired_running_containers = True
        labels = managed_labels(kind="container", **{"io.t3code.task": "thread-1"})
        self.client.inventory_data = inventory(containers=[
            container("c1", state="running", labels=labels), container("unowned"),
        ])
        routine = StorageSnapshot("/", 100, 80, 20, 80.0)
        warning = StorageSnapshot("/", 100, 70, 30, 70.0)
        with mock.patch("t3lifecycle.executor.snapshot", side_effect=[routine] * 3 + [warning] * 2):
            result = self._run(dry_run=False)
        self.assertEqual(self.client.calls, [("stop", "id-c1")])
        entry = next(d for d in result.report.decisions if d.name == "c1")
        self.assertEqual(entry.outcome, "kept")
        self.assertIs(entry.metadata["stopped"], True)
        self.assertIn("storage pressure fell to warning", entry.reason)
        text = format_summary(result.report)
        self.assertIn("[stopped, not removed]", text)
        self.assertNotIn("unowned:", text)

    def test_alerts_use_final_pressure_without_changing_planning_threshold(self):
        self.config.storage.warning_percent = 70
        self.config.storage.routine_percent = 75
        self.config.storage.aggressive_percent = 85
        self.config.storage.critical_percent = 90
        self.config.alerts.command = "mock-alert"
        self.config.alerts.critical_cooldown_minutes = 0
        for before, after, planned, label in (
            (95, 72, "critical", "warning"),
            (80, 95, "routine", "critical"),
            (95, 80, "critical", None),
            (95, 60, "critical", None),
            (95, None, "critical", None),
        ):
            with self.subTest(before=before, after=after), \
                 mock.patch("t3lifecycle.reporting.subprocess.run", return_value=mock.Mock(returncode=0)) as alert:
                initial = StorageSnapshot("/", 100, before, 100 - before, before)
                final = (StorageSnapshot("/", 100, after, 100 - after, after) if after is not None
                         else StorageSnapshot("/", 0, 0, 0, 0.0, available=False))
                with mock.patch("t3lifecycle.executor.snapshot", side_effect=[initial, initial, final]):
                    result = self._run(dry_run=False, docker=False, caches=False)
                self.assertEqual(result.report.threshold["level"], planned)
                if label is None:
                    alert.assert_not_called()
                else:
                    alert.assert_called_once()
                    self.assertIn(f"storage {after}% ({label})", alert.call_args.kwargs["input"])

    def test_stale_report_only_actions_cannot_execute(self):
        runner = StubRunner()
        target = self.root / "worktrees" / "former-candidate"
        target.mkdir()
        (target / "data").write_text("preserve")
        for kind, name, action in (
            ("worktree", str(target), "remove-orphan-worktree"),
            ("worktree", str(target), "cmd:git worktree remove former-candidate"),
            ("scratch", str(target), "remove-orphan-scratch"),
            ("scratch", str(target), "cmd:rm -rf former-candidate"),
            ("volume", "v1", "remove-volume"),
            ("volume", "v1", "cmd:docker volume rm v1"),
        ):
            with self.subTest(action=action):
                decision = Decision(kind, name, "planned", "stale", action=action)
                _execute_one(self.config, runner, mock.Mock(), mock.Mock(), decision)
                self.assertEqual(decision.outcome, "kept")
                self.assertIn("report-only", decision.reason)
        self.assertEqual(runner.commands, [])
        self.assertEqual((target / "data").read_text(), "preserve")

    def test_playwright_only_reports_unreferenced_directories_and_refuses_stale_actions(self):
        self._state_file()
        target = Path(self.config.paths.playwright_cache) / "firefox-9999"
        target.mkdir(parents=True)
        (target / "marker").write_text("preserve")
        os.utime(target, (OLD.timestamp(), OLD.timestamp()))
        self.config.caches.enabled = True
        scan = scan_caches(self.config, make_snapshot())
        scan.playwright_referenced = {"chromium-1255"}
        entry, = [d for d in plan_caches(self.config, scan, "critical") if d.name == str(target)]
        self.assertEqual(entry.outcome, "kept")
        self.assertFalse(entry.action)
        self.assertIn("report-only", entry.reason)
        stale = Decision("cache", str(target), "planned", "stale", action="remove-browser")
        runner = StubRunner()
        _execute_one(self.config, runner, mock.Mock(), mock.Mock(), stale)
        self.assertEqual(stale.outcome, "kept")
        self.assertEqual(runner.commands, [])
        self.assertEqual((target / "marker").read_text(), "preserve")

class FailClosedTests(unittest.TestCase):
    def test_incomplete_state_keeps_managed_resource(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            thread = make_thread(deleted=True)
            snapshot = make_snapshot([thread])
            snapshot.complete = False
            labels = managed_labels(**{"io.t3code.task": thread.id})
            decisions = plan_volumes(
                context(config, snapshot),
                inventory(volumes=[volume("v1", labels=labels)]),
            )
            self.assertEqual(decisions[0].outcome, "kept")
            self.assertIn("cannot be verified", decisions[0].reason)

    def test_missing_state_database_is_unavailable(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            state = load_t3_snapshot(config)
            self.assertFalse(state.available)
            self.assertFalse(state.verified)

    def test_partial_database_read_is_unavailable(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = make_config(root)
            userdata = root / "userdata"
            userdata.mkdir()
            db = sqlite3.connect(userdata / "statev2.sqlite")
            db.execute("CREATE TABLE projection_projects (project_id TEXT, title TEXT, workspace_root TEXT, deleted_at TEXT)")
            db.commit()
            db.close()
            state = load_t3_snapshot(config)
            self.assertFalse(state.available)
            self.assertFalse(state.verified)
            self.assertTrue(state.warnings)

    def test_live_activity_protects_archived_deleted_threads(self):
        cases = [
            make_thread(archived=True, run_status="running"),
            make_thread(archived=True, cwd="/live/session"),
        ]
        pending = make_thread(deleted=True)
        pending.pending_request = True
        cases.append(pending)
        for thread in cases:
            with self.subTest(thread=thread.id):
                with tempfile.TemporaryDirectory() as tmp:
                    config = make_config(Path(tmp))
                    snapshot = make_snapshot([thread])
                    self.assertFalse(
                        task_is_retired(snapshot, thread.id, now=NOW, recent_hours=24)
                    )
                    labels = managed_labels(**{"io.t3code.task": thread.id})
                    decisions = plan_volumes(
                        context(config, snapshot),
                        inventory(volumes=[volume("v1", labels=labels)]),
                    )
                    self.assertEqual(decisions[0].outcome, "kept")
                    self.assertIn("live activity", decisions[0].reason)

    def test_fully_retired_thread_is_eligible(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            thread = make_thread(deleted=True)
            snapshot = make_snapshot([thread])
            self.assertTrue(task_is_retired(snapshot, thread.id, now=NOW, recent_hours=24))
            labels = managed_labels(kind="container", **{"io.t3code.task": thread.id})
            decisions = plan_containers(
                context(config, snapshot),
                inventory(containers=[container("c1", labels=labels)]),
            )
            self.assertEqual(decisions[0].outcome, "planned")

    def test_incomplete_ownership_is_not_eligible(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            thread = make_thread(deleted=True)
            snapshot = make_snapshot([thread])
            cases = {
                "missing task": managed_labels(),
                "invalid lifecycle": managed_labels(
                    **{"io.t3code.task": thread.id, "io.t3code.state": "zombie"}
                ),
                "active lifecycle": managed_labels(
                    **{"io.t3code.task": thread.id, "io.t3code.state": "active"}
                ),
                "wrong owner": managed_labels(
                    **{"io.t3code.task": thread.id, "io.t3code.owner": "someone-else"}
                ),
            }
            for name, labels in cases.items():
                with self.subTest(name):
                    decisions = plan_volumes(
                        context(config, snapshot),
                        inventory(volumes=[volume("v1", labels=labels)]),
                    )
                    self.assertEqual(decisions[0].outcome, "kept")
            wrong_kind = managed_labels(kind="container", **{"io.t3code.task": thread.id})
            decisions = plan_volumes(
                context(config, snapshot),
                inventory(volumes=[volume("v1", labels=wrong_kind)]),
            )
            self.assertEqual(decisions[0].outcome, "kept")
            self.assertIn("resource type", decisions[0].reason)

    def test_unknown_task_identity_is_kept(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            snapshot = make_snapshot([make_thread(deleted=True)])
            labels = managed_labels(**{"io.t3code.task": "not-a-real-thread"})
            decisions = plan_volumes(
                context(config, snapshot),
                inventory(volumes=[volume("v1", labels=labels)]),
            )
            self.assertEqual(decisions[0].outcome, "kept")
            self.assertIn("does not exist", decisions[0].reason)

    def test_adoption_identity_mismatch_is_kept(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            thread = make_thread(deleted=True)
            snapshot = make_snapshot([thread])
            registry = Registry.load(config.registry_path)
            registry.put("volume", "v1", volume_ownership("v1", thread.id))
            decisions = plan_volumes(
                context(config, snapshot, registry),
                inventory(volumes=[volume("v1", created=NOW)]),
            )
            self.assertEqual(decisions[0].outcome, "kept")
            self.assertIn("identity no longer matches", decisions[0].reason)


class AdoptionTests(unittest.TestCase):
    def test_adoption_requires_task_identity_and_valid_state(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = make_config(root)
            make_state(root, deleted=True)
            snapshot = load_t3_snapshot(config)
            target = find_target(inventory(volumes=[volume("v1")]), "volume", "v1")
            with self.assertRaises(AdoptionError):
                build_adoption(config, snapshot, target, task_id="", lifecycle="active")
            with self.assertRaises(AdoptionError):
                build_adoption(config, snapshot, target, task_id="unknown", lifecycle="active")
            active_snapshot = load_t3_snapshot(config)
            active_snapshot.active_thread_ids = {"thread-1"}
            with self.assertRaises(AdoptionError):
                build_adoption(
                    config, active_snapshot, target, task_id="thread-1", lifecycle="retired"
                )
            retired = build_adoption(
                config, snapshot, target, task_id="thread-1", lifecycle="retired"
            )
            self.assertEqual(retired.lifecycle, "retired")

    def test_adoption_records_identity_and_refuses_silent_overwrite(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = make_config(root)
            make_state(root, deleted=True)
            snapshot = load_t3_snapshot(config)
            target = find_target(inventory(volumes=[volume("v1")]), "volume", "v1")
            ownership = build_adoption(
                config, snapshot, target, task_id="thread-1", lifecycle="retired"
            )
            self.assertTrue(ownership.identity)
            registry = Registry.load(config.registry_path)
            register_adoption(registry, target, ownership)
            with self.assertRaises(AdoptionError):
                register_adoption(registry, target, ownership)
            changed = build_adoption(
                config,
                snapshot,
                find_target(inventory(volumes=[volume("v1", created=NOW)]), "volume", "v1"),
                task_id="thread-1",
                lifecycle="retired",
            )
            with self.assertRaises(AdoptionError):
                register_adoption(registry, target, changed, replace=True)


class AdoptionCliTests(unittest.TestCase):
    def _args(self, root: Path, **overrides):
        values = {
            "confirm": True,
            "kind": "volume",
            "name": "v1",
            "task_id": "thread-1",
            "project_id": "",
            "worktree_id": "",
            "session_id": "",
            "role": "",
            "lifecycle": "active",
            "replace": False,
            "config": None,
            "base_dir": str(root),
        }
        values.update(overrides)
        return argparse.Namespace(**values)

    def test_adopt_refuses_missing_task_and_records_identity(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            make_state(root, deleted=True)
            FakeDockerClient.inventory_data = inventory(volumes=[volume("v1")])
            with mock.patch("t3lifecycle.cli.DockerClient", FakeDockerClient):
                self.assertEqual(cmd_adopt(self._args(root, task_id="")), 1)
                self.assertEqual(cmd_adopt(self._args(root)), 0)
                self.assertEqual(cmd_adopt(self._args(root)), 1)
            registry = Registry.load(root / "userdata" / "resource-lifecycle" / "registry.json")
            stored = registry.get("volume", "v1")
            self.assertIsNotNone(stored)
            self.assertTrue(stored.identity)
            self.assertEqual(stored.lifecycle, "active")

    def test_adopt_is_serialized_by_the_cleanup_lock(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            make_state(root, deleted=True)
            FakeDockerClient.inventory_data = inventory(volumes=[volume("v1")])
            state_dir = root / "userdata" / "resource-lifecycle"
            state_dir.mkdir(parents=True)
            with FileLock(state_dir / "cleanup.lock"):
                with mock.patch("t3lifecycle.cli.DockerClient", FakeDockerClient):
                    self.assertEqual(cmd_adopt(self._args(root)), 1)
            self.assertFalse((state_dir / "registry.json").exists())


class RegressionTests(unittest.TestCase):
    def test_malformed_registry_is_treated_as_denial_and_not_overwritten(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "registry.json"
            for payload in (
                "[]",
                '{"schema":"x","resources":{}}',
                '{"schema":1,"resources":{"volume:v1":null}}',
                '{"schema":1,"resources":{"volume:v1":{"managed":"false"}}}',
            ):
                with self.subTest(payload=payload):
                    path.write_text(payload)
                    registry = Registry.load(path)
                    self.assertTrue(registry.load_failed)
                    with self.assertRaises(RegistryError):
                        registry.save()
                    self.assertEqual(path.read_text(), payload)

    def test_naive_timestamp_is_normalised_to_utc(self):
        parsed = parse_timestamp("2026-11-01T12:00:00")
        self.assertIsNotNone(parsed)
        self.assertIsNotNone(parsed.tzinfo)
        self.assertEqual(parsed.utcoffset(), timedelta(0))

    def test_volume_without_backing_store_identity_is_kept(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            thread = make_thread(deleted=True)
            snapshot = make_snapshot([thread])
            decisions = plan_volumes(
                context(config, snapshot),
                inventory(
                    volumes=[
                        volume(
                            "v1",
                            labels=managed_labels(**{"io.t3code.task": thread.id}),
                            instance_id="",
                        )
                    ]
                ),
            )
            self.assertEqual(decisions[0].outcome, "kept")
            self.assertIn("stable volume identity", decisions[0].reason)

    def test_volume_adoption_requires_stable_identity(self):
        with self.assertRaises(AdoptionError):
            find_target(inventory(volumes=[volume("v1", instance_id="")]), "volume", "v1")

    def test_legacy_report_only_settings_validate_without_enabling_removal(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "config.toml"
            path.write_text('[safety]\nallow_data_volume_removal = false\nworktree_mode = "report"\nscratch_mode = "report"\n')
            load_config(path)
            for option in ('allow_data_volume_removal = true', 'worktree_mode = "delete-orphans"', 'scratch_mode = "delete-orphans"'):
                path.write_text(f"[safety]\n{option}\n")
                with self.assertRaises(ConfigError):
                    load_config(path)

    def test_config_rejects_inverted_data_retention_and_wrong_types(self):
        config = Config()
        config.retention.volume_days = 14
        config.retention.data_volume_days = 1
        with self.assertRaises(ConfigError):
            config.retention.validate()
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "config.toml"
            path.write_text('[safety]\nbuild_cache_prune = "false"\n')
            with self.assertRaises(ConfigError):
                load_config(path)

    def test_unavailable_check_mount_disables_auto_cleanup(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            config.storage.check_mount = str(Path(tmp) / "missing")
            current = storage_snapshot(config)
            self.assertFalse(current.available)
            self.assertFalse(evaluate(config, current).should_cleanup)

    def test_thread_payload_with_wrong_shape_invalidates_snapshot(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = make_config(root)
            make_state(root, deleted=True)
            db = sqlite3.connect(root / "userdata" / "statev2.sqlite")
            db.execute(
                "UPDATE orchestration_v2_projection_threads SET payload_json = '[]'"
            )
            db.commit()
            db.close()
            snapshot = load_t3_snapshot(config)
            self.assertFalse(snapshot.verified)
            self.assertTrue(any("JSON object" in warning for warning in snapshot.warnings))

    def test_database_path_with_uri_delimiters_is_readable(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "srv#t3"
            root.mkdir()
            config = make_config(root)
            make_state(root, deleted=True)
            snapshot = load_t3_snapshot(config)
            self.assertTrue(snapshot.verified)
            self.assertIn("thread-1", snapshot.threads)

    def test_running_session_without_cwd_protects_task(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = make_config(root)
            make_state(root, deleted=True)
            db = sqlite3.connect(root / "userdata" / "statev2.sqlite")
            db.execute(
                "INSERT INTO orchestration_v2_projection_provider_sessions VALUES (?,?,?,?,?,?,?,?,?)",
                ("session-1", "thread-1", "opencode", "running", None, OLD.isoformat(), "{}", None, None),
            )
            db.commit()
            db.close()
            snapshot = load_t3_snapshot(config)
            self.assertTrue(snapshot.threads["thread-1"].session_running)
            self.assertFalse(
                task_is_retired(snapshot, "thread-1", now=NOW, recent_hours=24)
            )

    def test_settings_with_non_object_json_is_a_warning_not_a_crash(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = make_config(root)
            make_state(root, deleted=True)
            (root / "userdata" / "settings.json").write_text("[]")
            snapshot = load_t3_snapshot(config)
            self.assertTrue(snapshot.available)
            self.assertTrue(any("must contain a JSON object" in w for w in snapshot.warnings))

    def test_playwright_manifest_with_wrong_shape_protects_browsers(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            config.caches.enabled = True
            project = Path(tmp) / "repo"
            manifest = project / "node_modules" / "playwright-core" / "browsers.json"
            manifest.parent.mkdir(parents=True)
            manifest.write_text("[]")
            snapshot = make_snapshot([], projects=[Project("p", "p", str(project))])
            cache = Path(config.paths.playwright_cache)
            (cache / "chromium-1").mkdir(parents=True)
            decisions = plan_caches(config, scan_caches(config, snapshot), "critical")
            by_name = {Path(decision.name).name: decision for decision in decisions}
            self.assertIn("chromium-1", by_name)
            self.assertEqual(by_name["chromium-1"].outcome, "kept")

    def test_scratch_project_workspace_is_protected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = make_config(root)
            workspace = root / "scratch" / "demo"
            workspace.mkdir(parents=True)
            decisions = audit_scratch(
                config,
                make_snapshot([], projects=[Project("p", "p", str(workspace))]),
                include_sizes=False,
            )
            self.assertEqual(decisions, [])

    def test_unknown_scratch_mtime_is_kept(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = make_config(root)
            (root / "scratch" / "demo").mkdir(parents=True)
            with mock.patch("t3lifecycle.worktrees.mtime", return_value=None):
                decisions = audit_scratch(
                    config, make_snapshot([]), include_sizes=False
                )
            self.assertEqual(decisions[0].outcome, "kept")
            self.assertIn("unknown", decisions[0].reason)

    def test_paused_container_is_not_scheduled_for_removal(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            thread = make_thread(deleted=True)
            snapshot = make_snapshot([thread])
            decisions = plan_containers(
                context(config, snapshot),
                inventory(
                    containers=[
                        container(
                            "c1",
                            state="paused",
                            labels=managed_labels(
                                kind="container", **{"io.t3code.task": thread.id}
                            ),
                        )
                    ]
                ),
            )
            self.assertEqual(decisions[0].outcome, "kept")
            self.assertIn("not a stopped state", decisions[0].reason)

    def test_docker_timestamp_beats_old_created_at_label(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            thread = make_thread(deleted=True)
            snapshot = make_snapshot([thread])
            labels = managed_labels(
                kind="container",
                **{"io.t3code.task": thread.id, "io.t3code.created-at": OLD.isoformat()},
            )
            decisions = plan_containers(
                context(config, snapshot),
                inventory(
                    containers=[container("c1", labels=labels, created=NOW)]
                ),
            )
            self.assertEqual(decisions[0].outcome, "kept")
            self.assertIn("retention", decisions[0].reason)

    def test_build_cache_requires_verified_t3_state(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp), build_cache_prune=True)
            verified = plan_build_cache(context(config, make_snapshot(), level="critical"))
            self.assertEqual(len(verified), 1)
            self.assertEqual(verified[0].outcome, "planned")
            self.assertIn("docker builder prune", verified[0].action)
            unverified = T3Snapshot(available=False, complete=False, database="gone")
            self.assertEqual(
                plan_build_cache(context(config, unverified, level="critical")), []
            )

    def test_image_usage_uses_resolved_image_id(self):
        with tempfile.TemporaryDirectory() as tmp:
            runner = StubRunner(
                outputs={
                    ("docker", "version"): "24.0.0\n",
                    ("docker", "ps", "-aq", "--no-trunc"): "container-1\n",
                    ("docker", "container", "inspect", "container-1"): json.dumps(
                        [
                            {
                                "Id": "container-1",
                                "Name": "/c1",
                                "Image": "sha256:image-a",
                                "Created": OLD.isoformat(),
                                "Config": {"Image": "app:latest", "Labels": {}},
                                "State": {"Status": "running"},
                                "Mounts": [],
                                "SizeRw": 1,
                            }
                        ]
                    ),
                    ("docker", "volume", "ls", "-q"): "",
                    ("docker", "network", "ls", "-q"): "",
                    ("docker", "image", "ls", "-aq", "--no-trunc"): "sha256:image-a\nsha256:image-b\n",
                    ("docker", "image", "inspect", "sha256:image-a", "sha256:image-b"): json.dumps(
                        [
                            {
                                "Id": "sha256:image-a",
                                "RepoTags": ["app:latest"],
                                "Created": OLD.isoformat(),
                                "Size": 1,
                                "Config": {"Labels": {}},
                            },
                            {
                                "Id": "sha256:image-b",
                                "RepoTags": ["app:latest"],
                                "Created": OLD.isoformat(),
                                "Size": 1,
                                "Config": {"Labels": {}},
                            },
                        ]
                    ),
                }
            )
            inv = DockerClient(runner).inventory(measure_volumes=False)
            self.assertEqual(inv.errors, [])
            by_id = {image.id: image for image in inv.images}
            self.assertEqual(by_id["sha256:image-a"].in_use_by, ("c1",))
            self.assertEqual(by_id["sha256:image-b"].in_use_by, ())

    def test_invalid_webhook_url_records_an_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            config.alerts.webhook_url = "not a url"
            report = mock.Mock()
            report.threshold = {"level": "warning"}
            config.storage.min_free_gib = 0
            report.storage_after = StorageSnapshot("/", 100, 71, 29, 71.0)
            report.reclaimed_bytes = 0
            report.counts = {}
            report.to_dict.return_value = {}
            errors = send_alert(config, report)
            self.assertTrue(errors)
            self.assertIn("webhook failed", errors[0])

    def test_verify_fails_when_registry_cannot_be_loaded(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            args = argparse.Namespace(config=None, base_dir=str(root))
            loaded = _load(args)
            loaded.state_path.mkdir(parents=True, exist_ok=True)
            loaded.registry_path.write_text("[]")
            self.assertEqual(cmd_verify(args), 1)

    def test_base_dir_rebase_only_rewrites_contained_paths(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config_path = root / "config.toml"
            config_path.write_text(
                "[paths]\n"
                'base_dir = "/opt/t3code"\n'
                'scratch_dir = "/opt/t3code/../shared/scratch"\n'
            )
            args = argparse.Namespace(config=str(config_path), base_dir="/srv/t3")
            config = _load(args)
            # A path escaping the old base must not be rewritten into the new one.
            self.assertEqual(
                os.path.realpath(config.paths.scratch_dir),
                os.path.realpath("/opt/shared/scratch"),
            )
            self.assertTrue(config.paths.state_dir.startswith("/srv/t3/"))
            self.assertEqual(config.paths.base_dir, "/srv/t3")

    def test_cache_command_reports_measured_reclaim_not_estimate(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "cache"
            target.mkdir()
            file_path = target / "payload"
            file_path.write_text("0123456789")

            class Runner:
                def run(self, argv, timeout=None):
                    file_path.unlink()
                    return CommandResult([str(a) for a in argv], 0, "", "")

            decision = Decision(
                "cache",
                str(target),
                "planned",
                "npm cache verify",
                bytes=999999,
                action="cmd:true",
            )
            execute_cache_decision(decision, Runner(), dry_run=False)
            self.assertEqual(decision.outcome, "removed")
            self.assertEqual(decision.bytes, len("0123456789"))


    def test_registry_rejects_duplicate_keys_without_writing(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "registry.json"
            for contents, key in (
                (b'{"schema":2,"schema":1,"resources":{}}', "schema"),
                (b'{"schema":1,"resources":{},"resources":{}}', "resources"),
                (b'{"schema":1,"resources":{"volume:v1":{},"volume:v1":{}}}', "volume:v1"),
                (b'{"schema":1,"resources":{"volume:v1":{"owner":"old","owner":"new"}}}', "owner"),
            ):
                with self.subTest(key=key):
                    path.write_bytes(contents)
                    registry = Registry.load(path)
                    self.assertTrue(registry.load_failed)
                    self.assertEqual(registry.resources, {})
                    self.assertTrue(any(f"duplicate JSON key {key!r}" in w for w in registry.warnings))
                    with self.assertRaises(RegistryError):
                        registry.save()
                    self.assertEqual(path.read_bytes(), contents)

    def test_registry_without_resources_key_is_invalid(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "registry.json"
            path.write_text('{"schema": 1}')
            registry = Registry.load(path)
            self.assertTrue(registry.load_failed)
            path.write_text('{"schema": 1, "resources": {}}')
            registry = Registry.load(path)
            self.assertFalse(registry.load_failed)

    def test_registry_rejects_explicit_unsupported_schema_without_writing(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "registry.json"
            self.assertFalse(Registry.load(path).load_failed)
            for schema in (0, 2, -1, True, 1.0, "1", None):
                with self.subTest(schema=schema):
                    contents = json.dumps({"schema": schema, "resources": {}})
                    path.write_text(contents)
                    registry = Registry.load(path)
                    self.assertTrue(registry.load_failed)
                    self.assertTrue(any("unsupported schema" in w for w in registry.warnings))
                    with self.assertRaises(RegistryError):
                        registry.save()
                    self.assertEqual(path.read_text(), contents)

    def test_registry_read_permission_error_is_recorded(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "registry.json"
            with mock.patch(
                "t3lifecycle.registry.Path.read_text",
                side_effect=PermissionError("permission denied"),
            ):
                registry = Registry.load(path)
            self.assertTrue(registry.load_failed)
            self.assertTrue(any("permission denied" in w for w in registry.warnings))

    def test_storage_snapshot_requires_a_mount_point(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            directory = Path(tmp) / "plain-directory"
            directory.mkdir()
            config.storage.check_mount = str(directory)
            current = storage_snapshot(config)
            self.assertFalse(current.available)
            self.assertIn("not a mount point", current.error)

    def test_invalid_mount_path_returns_unavailable(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            config.storage.check_mount = "/invalid\0mount"
            current = storage_snapshot(config)
            self.assertFalse(current.available)
            self.assertIn("storage.check_mount", current.error)
            self.assertFalse(evaluate(config, current).should_cleanup)

    def test_bind_mount_requires_matching_path_and_open_mount_id(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            target = Path(tmp) / "bind mount"
            target.mkdir()
            config.storage.check_mount = str(target)
            encoded = os.fsencode(target).replace(b" ", rb"\040")
            table = b"58 22 8:1 /source " + encoded + b" rw - ext4 /dev/test rw\n"
            read_bytes = Path.read_bytes

            def read_proc(path):
                if path == Path("/proc/self/mountinfo"):
                    return table
                if str(path).startswith("/proc/self/fdinfo/"):
                    return b"mnt_id:\t" + fd_mount_id + b"\n"
                return read_bytes(path)

            for fd_mount_id, blocks, matches, measured in (
                (b"58", 100, True, True),
                (b"22", 100, False, False),
                (b"58", 0, False, True),
            ):
                with self.subTest(fd_mount_id=fd_mount_id, blocks=blocks), \
                     mock.patch.object(Path, "read_bytes", read_proc), \
                     mock.patch("t3lifecycle.storage.os.path.ismount", return_value=False), \
                     mock.patch("t3lifecycle.storage.os.fstatvfs", return_value=mock.Mock(
                         f_blocks=blocks, f_frsize=4096, f_bavail=5, f_bfree=5
                     )) as filesystem:
                    current = storage_snapshot(config)
                self.assertEqual(current.available, matches)
                self.assertEqual(evaluate(config, current).should_cleanup, matches)
                self.assertEqual(filesystem.called, measured)
                if measured:
                    self.assertIsInstance(filesystem.call_args.args[0], int)

    def test_statvfs_permission_error_returns_an_unavailable_snapshot(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            config.storage.check_mount = "/"
            with mock.patch(
                "t3lifecycle.storage.os.fstatvfs",
                side_effect=PermissionError("permission denied"),
            ):
                current = storage_snapshot(config)
            self.assertFalse(current.available)
            self.assertIn("permission denied", current.error)

    def test_thread_worktree_path_wrong_type_invalidates_snapshot(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = make_config(root)
            make_state(root, deleted=True)
            db = sqlite3.connect(root / "userdata" / "statev2.sqlite")
            db.execute(
                "UPDATE orchestration_v2_projection_threads SET payload_json = ?",
                (json.dumps({"worktreePath": ["/srv/t3/worktrees/job"]}),),
            )
            db.commit()
            db.close()
            snapshot = load_t3_snapshot(config)
            self.assertFalse(snapshot.verified)
            self.assertTrue(
                any("worktreePath" in warning for warning in snapshot.warnings)
            )

    def test_provider_session_statuses_follow_the_server_liveness_rule(self):
        cases = (
            ("starting", True),
            ("ready", True),
            ("waiting", True),
            ("error", True),
            ("stopped", False),
        )
        for status, expected in cases:
            with self.subTest(status=status), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                config = make_config(root)
                make_state(root, deleted=True)
                db = sqlite3.connect(root / "userdata" / "statev2.sqlite")
                db.execute(
                    "INSERT INTO orchestration_v2_projection_provider_sessions "
                    "VALUES (?,?,?,?,?,?,?,?,?)",
                    (
                        "session-1",
                        "thread-1",
                        "opencode",
                        status,
                        None,
                        OLD.isoformat(),
                        "{}",
                        None,
                        None,
                    ),
                )
                db.commit()
                db.close()
                snapshot = load_t3_snapshot(config)
                self.assertEqual(
                    snapshot.threads["thread-1"].session_running, expected
                )

    def test_worktree_porcelain_z_preserves_a_trailing_space(self):
        runner = StubRunner(
            outputs={
                (
                    "git",
                    "-C",
                    "/repo",
                    "worktree",
                    "list",
                    "--porcelain",
                    "-z",
                ): "worktree /repo\x00HEAD abc\x00\x00worktree /repo/t3-old \x00HEAD def\x00\x00"
            }
        )
        self.assertEqual(
            _registered_worktrees(runner, "/repo"), ["/repo", "/repo/t3-old "]
        )

    def test_worktree_porcelain_without_z_does_not_guess_paths(self):
        runner = StubRunner()
        runner.fail_commands.add(
            ("git", "-C", "/repo", "worktree", "list", "--porcelain", "-z")
        )
        self.assertIsNone(_registered_worktrees(runner, "/repo"))

    def test_git_probe_ignores_callers_repository_environment(self):
        with tempfile.TemporaryDirectory() as tmp:
            clean = Path(tmp) / "clean"
            dirty = Path(tmp) / "dirty"
            runner = CommandRunner()
            git_config = Path(tmp) / "gitconfig"
            git_config.write_text("[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = /nonexistent/test-signer\n")
            with mock.patch.dict(os.environ, {"GIT_CONFIG_GLOBAL": str(git_config)}):
                for repo in (clean, dirty):
                    repo.mkdir()
                    for args in (["init", "-q"], ["-c", "user.name=Test", "-c", "user.email=test@example.com",
                                                   "commit", "--no-gpg-sign", "--allow-empty", "-qm", "initial"]):
                        result = runner.run(["git", "-C", str(repo), *args])
                        self.assertTrue(result.ok, result.stderr)
            (dirty / "untracked").write_text("change")
            with mock.patch.dict(os.environ, {
                "GIT_DIR": str(clean / ".git"),
                "GIT_WORK_TREE": str(clean),
                "GIT_COMMON_DIR": str(clean / ".git"),
                "GIT_INDEX_FILE": str(clean / ".git" / "index"),
            }):
                self.assertFalse(git_dirty(runner, str(clean))[0])
                self.assertTrue(git_dirty(runner, str(dirty))[0])
                self.assertEqual(_registered_worktrees(runner, str(dirty)), [str(dirty)])

    def test_audit_excludes_worktree_containing_a_project_workspace(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = make_config(root)
            orphan = Path(config.paths.worktrees_dir) / "t3-orphan"
            workspace = orphan / "workspace"
            workspace.mkdir(parents=True)
            snapshot = make_snapshot(
                [], projects=[Project("p", "p", str(workspace))]
            )
            audit = audit_worktrees(config, snapshot, CommandRunner(), include_sizes=False)
            self.assertNotIn(str(orphan), audit.orphans)

    def test_warning_alert_failure_returns_nonzero_and_reports_to_stderr(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            threshold = mock.Mock(
                level="warning",
                should_cleanup=False,
                used_percent=71.0,
                reason="warning threshold reached",
            )
            with mock.patch("t3lifecycle.cli._load", return_value=config), \
                 mock.patch("t3lifecycle.cli.snapshot", return_value=mock.Mock(used_percent=71.0)), \
                 mock.patch("t3lifecycle.cli.evaluate", return_value=threshold), \
                 mock.patch("t3lifecycle.cli.send_alert", return_value=["webhook failed"]), \
                 mock.patch("sys.stdout", new_callable=io.StringIO) as out, \
                 mock.patch("sys.stderr", new_callable=io.StringIO) as err:
                code = cmd_auto(argparse.Namespace(json=False))
            self.assertEqual(code, 1)
            self.assertIn("alert delivery failed", err.getvalue())
            self.assertIn("warning threshold reached", out.getvalue())

    def test_main_reports_oserror_as_a_concise_file_operation_error(self):
        with mock.patch(
            "t3lifecycle.cli.cmd_audit", side_effect=OSError("disk full")
        ), mock.patch("sys.stderr", new_callable=io.StringIO) as err:
            code = main(["audit"])
        self.assertEqual(code, 1)
        self.assertIn("file operation failed: disk full", err.getvalue())

    def test_alert_cooldown_ignores_a_naive_timestamp(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            config.alerts.command = "true"
            config.storage.min_free_gib = 0
            (config.state_path / "last-alert").write_text("2026-12-01T10:00:00")
            report = mock.Mock(
                threshold={"level": "warning"},
                storage_after=StorageSnapshot("/", 1, 1, 0, 71.0),
                reclaimed_bytes=0,
                counts={},
            )
            with mock.patch("t3lifecycle.reporting.subprocess.run") as run:
                run.return_value.returncode = 0
                errors = send_alert(config, report)
            self.assertEqual(errors, [])
            self.assertTrue(run.called)

class ConcurrencyTests(unittest.TestCase):
    def test_second_cleanup_cannot_start(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "cleanup.lock"
            with FileLock(path):
                with self.assertRaises(LockBusy):
                    with FileLock(path):
                        pass
            with FileLock(path):
                pass


def make_state(
    root: Path, deleted: bool = True, worktree_path: str | None = None
) -> None:
    userdata = root / "userdata"
    userdata.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(userdata / "statev2.sqlite")
    db.executescript(
        """
        CREATE TABLE projection_projects (
            project_id TEXT, title TEXT, workspace_root TEXT, deleted_at TEXT
        );
        CREATE TABLE orchestration_v2_projection_threads (
            thread_id TEXT, project_id TEXT, title TEXT, default_provider TEXT,
            runtime_mode TEXT, interaction_mode TEXT, active_provider_thread_id TEXT,
            created_at TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT,
            payload_json TEXT, provider_instance_id TEXT, fork_run_ids_json TEXT
        );
        CREATE TABLE orchestration_v2_projection_runs (
            run_id TEXT, thread_id TEXT, ordinal INTEGER, provider TEXT,
            provider_thread_id TEXT, status TEXT, requested_at TEXT, completed_at TEXT,
            payload_json TEXT, provider_instance_id TEXT
        );
        CREATE TABLE orchestration_v2_projection_provider_sessions (
            provider_session_id TEXT, thread_id TEXT, provider TEXT, status TEXT,
            model TEXT, updated_at TEXT, payload_json TEXT, driver TEXT,
            provider_instance_id TEXT
        );
        CREATE TABLE orchestration_v2_projection_runtime_requests (
            runtime_request_id TEXT, thread_id TEXT, node_id TEXT, provider_turn_id TEXT,
            kind TEXT, status TEXT, created_at TEXT, resolved_at TEXT, payload_json TEXT
        );
        """
    )
    db.execute(
        "INSERT INTO projection_projects VALUES (?,?,?,?)",
        ("project-1", "project", str(root / "repo"), None),
    )
    deleted_at = OLD.isoformat() if deleted else None
    db.execute(
        "INSERT INTO orchestration_v2_projection_threads VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            "thread-1", "project-1", "thread", "opencode", "default", "default", None,
            OLD.isoformat(), OLD.isoformat(), None, deleted_at,
            json.dumps(
                {
                    "worktreePath": worktree_path,
                    "settledAt": OLD.isoformat(),
                }
            ),
            None, None,
        ),
    )
    db.execute(
        "INSERT INTO orchestration_v2_projection_runs VALUES (?,?,?,?,?,?,?,?,?,?)",
        ("run-1", "thread-1", 1, "opencode", None, "completed", OLD.isoformat(), OLD.isoformat(), "{}", None),
    )
    db.commit()
    db.close()
    (userdata / "settings.json").write_text(
        json.dumps({"storageCleanup": {"worktreeAfterDays": 1}})
    )


if __name__ == "__main__":
    unittest.main()
