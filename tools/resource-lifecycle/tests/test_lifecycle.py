from __future__ import annotations

import argparse
import json
import os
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
from t3lifecycle.caches import CacheScan, CacheUsage, plan_caches, scan_caches
from t3lifecycle.config import (
    CacheConfig,
    Config,
    PathsConfig,
    RetentionConfig,
    SafetyConfig,
    StorageConfig,
)
from t3lifecycle.cli import cmd_adopt
from t3lifecycle.docker import CommandResult, CommandRunner, DockerClient
from t3lifecycle.executor import _execute_docker, _remove_scratch, _remove_worktree, run_cleanup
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
from t3lifecycle.registry import Registry
from t3lifecycle.reporting import FileLock, LockBusy
from t3lifecycle.storage import evaluate
from t3lifecycle.t3state import T3Snapshot, load_t3_snapshot, task_is_retired
from t3lifecycle.worktrees import WorktreeAudit, audit_scratch, plan_worktrees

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
    config.storage = StorageConfig(check_mount=str(root), auto_cleanup=True)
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


def volume_ownership(name: str, task_id: str, *, created=OLD, lifecycle="retired") -> Ownership:
    return Ownership(
        managed=True,
        owner="t3code",
        task_id=task_id,
        resource_type="volume",
        created_at=created,
        lifecycle=lifecycle,
        source="adoption",
        verified=True,
        identity=resource_identity("volume", name, created_at=created),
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
        runner = StubRunner([("docker", "volume", "inspect", "v1")])
        runner.run = lambda args, timeout=None, check=False: (  # type: ignore[assignment]
            CommandResult([str(a) for a in args], 1, "", "inspect failed")
            if list(args)[:2] == ["docker", "volume"]
            else CommandResult([str(a) for a in args], 0, "", "")
        )
        client = DockerClient(runner)
        self.assertTrue(client.inventory().errors)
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
            self.assertEqual(decisions[0].outcome, "planned")
            self.assertEqual(decisions[0].action, "remove-volume")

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

    def test_postgres_and_redis_data_volumes_require_explicit_opt_in(self):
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
            self.assertTrue(all(decision.outcome == "kept" for decision in decisions))
            self.assertTrue(all("allow_data_volume_removal" in decision.reason for decision in decisions))

            config.safety.allow_data_volume_removal = True
            decisions = plan_volumes(context(config, snapshot, registry), inv)
            self.assertTrue(all(decision.outcome == "planned" for decision in decisions))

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
            self.assertIn("allow_data_volume_removal", decisions[0].reason)
            config.safety.allow_data_volume_removal = True
            decisions = plan_volumes(context(config, snapshot), inv)
            self.assertEqual(decisions[0].outcome, "planned")
            self.assertIn("data volume", decisions[0].reason)

    def test_data_volume_retention_is_longer_than_ordinary_volume(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            config.safety.allow_data_volume_removal = True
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
            self.assertIn("worktree_mode=report", decisions[0].reason)

            config.safety.worktree_mode = "delete-orphans"
            decisions = plan_worktrees(config, audit, make_snapshot(), NOW)
            self.assertEqual(decisions[0].outcome, "planned")
            self.assertEqual(decisions[0].action, "remove-orphan-worktree")

    def test_orphan_scratch_respects_retention(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
            orphan = Path(config.paths.scratch_dir) / "leftover"
            orphan.mkdir()
            decisions = audit_scratch(config, make_snapshot())
            self.assertEqual(decisions[0].outcome, "kept")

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
            snapshot = make_snapshot()
            routine = plan_build_cache(context(config, snapshot, level="routine"))
            critical = plan_build_cache(context(config, snapshot, level="critical"))
            self.assertIn("until=72h", routine[0].action)
            self.assertIn("until=6h", critical[0].action)


class CacheTests(unittest.TestCase):
    def test_native_cache_commands_are_preferred(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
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
            self.assertEqual(actions[config.paths.npm_cache], "cmd:npm cache verify")
            self.assertEqual(actions[config.paths.uv_cache], "cmd:uv cache prune")
            self.assertEqual(actions[config.paths.pnpm_store], "cmd:pnpm store prune")

    def test_playwright_referenced_revisions_are_protected(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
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
            self.assertEqual(by_name["firefox-9999"].outcome, "planned")

    def test_playwright_unreadable_manifest_protects_everything(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(Path(tmp))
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
            self.assertTrue(all(decision.outcome == "kept" for decision in decisions))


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

    def inventory(self, measure_volumes=True):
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
        # Force the cleanup branch regardless of the real filesystem usage in CI.
        self.config.storage.warning_percent = 1
        self.config.storage.routine_percent = 2
        self.config.storage.aggressive_percent = 3
        self.config.storage.critical_percent = 4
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
        thread_id = "thread-1"
        self.client.inventory_data = inventory(
            volumes=[volume("v1", labels=managed_labels(**{"io.t3code.task": thread_id}))]
        )
        registry = Registry.load(self.config.registry_path)
        registry.put("volume", "v1", volume_ownership("v1", thread_id))
        registry.save()
        result = self._run(dry_run=True)
        self.assertEqual(self.client.calls, [])
        volume_entries = [d for d in result.report.decisions if d.kind == "volume"]
        self.assertEqual(volume_entries[0].outcome, "planned")
        self.assertIn("[dry-run]", volume_entries[0].reason)
        self.assertFalse((self.config.state_path / "latest.json").exists())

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
        self.client.fail = {"volume-rm"}
        self.client.inventory_data = inventory(
            containers=[
                container("c1", labels=managed_labels(kind="container", **{"io.t3code.task": thread_id}))
            ],
            volumes=[volume("v1", labels=managed_labels(**{"io.t3code.task": thread_id}))],
        )
        registry = Registry.load(self.config.registry_path)
        registry.put("volume", "v1", volume_ownership("v1", thread_id))
        registry.save()
        result = self._run(dry_run=False)
        entries = {d.name: d for d in result.report.decisions}
        self.assertEqual(entries["c1"].outcome, "removed")
        self.assertEqual(entries["v1"].outcome, "failed")
        self.assertTrue(result.report.errors)

    def test_interruption_keeps_resource_when_task_becomes_active(self):
        self._state_file(deleted=True)
        thread_id = "thread-1"
        self.client.inventory_data = inventory(
            volumes=[volume("v1", labels=managed_labels(**{"io.t3code.task": thread_id}))]
        )
        registry = Registry.load(self.config.registry_path)
        registry.put("volume", "v1", volume_ownership("v1", thread_id))
        registry.save()

        from t3lifecycle.t3state import load_t3_snapshot

        planned_snapshot = load_t3_snapshot(self.config)
        active_snapshot = load_t3_snapshot(self.config)
        active_snapshot.active_thread_ids = {thread_id}
        with mock.patch(
            "t3lifecycle.executor.load_t3_snapshot",
            side_effect=[planned_snapshot, active_snapshot],
        ):
            result = self._run(dry_run=False)
        entry = next(d for d in result.report.decisions if d.kind == "volume")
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
        self.client.inventory_data = inventory(volumes=[volume("v1")])
        registry = Registry.load(self.config.registry_path)
        registry.put("volume", "v1", volume_ownership("v1", thread_id))
        registry.save()
        planned = load_t3_snapshot(self.config)
        unavailable = T3Snapshot(available=False, complete=False, database="gone")
        with mock.patch(
            "t3lifecycle.executor.load_t3_snapshot",
            side_effect=[planned, unavailable],
        ):
            result = self._run(dry_run=False)
        entry = next(d for d in result.report.decisions if d.kind == "volume")
        self.assertEqual(entry.outcome, "kept")
        self.assertIn("could not be verified", entry.reason)
        self.assertEqual(self.client.calls, [])

    def test_executor_rejects_recreated_volume_with_same_name(self):
        self._state_file()
        thread_id = "thread-1"
        registry = Registry.load(self.config.registry_path)
        registry.put("volume", "v1", volume_ownership("v1", thread_id))
        registry.save()
        ctx = context(self.config, load_t3_snapshot(self.config))
        decision = plan_volumes(ctx, inventory(volumes=[volume("v1", created=OLD)]))[0]
        self.assertEqual(decision.outcome, "planned")
        self.client.inventory_data = inventory(volumes=[volume("v1", created=NOW)])
        with mock.patch("t3lifecycle.executor.DockerClient", self.client):
            _execute_docker(
                self.config, CommandRunner(), mock.Mock(warnings=[]), None, decision
            )
        self.assertEqual(decision.outcome, "kept")
        self.assertIn("identity changed", decision.reason)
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

    def test_executor_rechecks_ownership_lifecycle_before_volume_delete(self):
        self._state_file()
        thread_id = "thread-1"
        registry = Registry.load(self.config.registry_path)
        ownership = volume_ownership("v1", thread_id)
        registry.put("volume", "v1", ownership)
        registry.save()
        ctx = context(self.config, load_t3_snapshot(self.config))
        decision = plan_volumes(ctx, inventory(volumes=[volume("v1")]))[0]
        self.assertEqual(decision.outcome, "planned")
        ownership.lifecycle = "active"
        registry.save()
        self.client.inventory_data = inventory(volumes=[volume("v1")])
        with mock.patch("t3lifecycle.executor.DockerClient", self.client):
            _execute_docker(
                self.config, CommandRunner(), mock.Mock(warnings=[]), None, decision
            )
        self.assertEqual(decision.outcome, "kept")
        self.assertIn("no longer valid", decision.reason)
        self.assertEqual(self.client.calls, [])

    def test_executor_rechecks_data_classification_before_volume_delete(self):
        self._state_file()
        thread_id = "thread-1"
        registry = Registry.load(self.config.registry_path)
        registry.put("volume", "v1", volume_ownership("v1", thread_id))
        registry.save()
        ctx = context(self.config, load_t3_snapshot(self.config))
        decision = plan_volumes(
            ctx, inventory(volumes=[volume("v1", content_kind="config")])
        )[0]
        self.assertEqual(decision.outcome, "planned")
        self.client.inventory_data = inventory(
            volumes=[volume("v1", content_kind="postgres:16")]
        )
        with mock.patch("t3lifecycle.executor.DockerClient", self.client):
            _execute_docker(
                self.config, CommandRunner(), mock.Mock(warnings=[]), None, decision
            )
        self.assertEqual(decision.outcome, "kept")
        self.assertIn("allow_data_volume_removal", decision.reason)
        self.assertEqual(self.client.calls, [])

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
            labels = managed_labels(**{"io.t3code.task": thread.id})
            decisions = plan_volumes(
                context(config, snapshot),
                inventory(volumes=[volume("v1", labels=labels)]),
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


class WorktreeSafetyTests(unittest.TestCase):
    def test_copy_directory_is_not_deleted_as_a_worktree(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = make_config(root)
            make_state(root, deleted=True)
            target = root / "worktrees" / "copy"
            target.mkdir()
            (target / "file.txt").write_text("data")
            decision = Decision(
                "worktree", str(target), "planned", "orphan", action="remove-orphan-worktree"
            )
            _remove_worktree(config, mock.Mock(warnings=[]), decision)
            self.assertEqual(decision.outcome, "kept")
            self.assertIn("linked git worktree", decision.reason)
            self.assertTrue(target.exists())

    def test_worktree_with_unverified_cleanliness_is_not_deleted(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = make_config(root)
            make_state(root, deleted=True)
            target = root / "worktrees" / "broken"
            target.mkdir()
            (target / ".git").write_text("gitdir: /does/not/exist\n")
            decision = Decision(
                "worktree", str(target), "planned", "orphan", action="remove-orphan-worktree"
            )
            _remove_worktree(config, mock.Mock(warnings=[]), decision)
            self.assertEqual(decision.outcome, "kept")
            self.assertIn("cleanliness could not be proven", decision.reason)
            self.assertTrue(target.exists())

    def test_referenced_scratch_directory_is_not_deleted(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = make_config(root)
            target = root / "scratch" / "referenced"
            target.mkdir()
            make_state(root, deleted=True, worktree_path=str(target))
            decision = Decision(
                "scratch", str(target), "planned", "orphan", action="remove-orphan-scratch"
            )
            _remove_scratch(config, mock.Mock(warnings=[]), decision)
            self.assertEqual(decision.outcome, "kept")
            self.assertIn("became referenced", decision.reason)
            self.assertTrue(target.exists())

    def test_scratch_outside_configured_root_is_not_deleted(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = make_config(root)
            make_state(root, deleted=True)
            outside = root / "outside"
            outside.mkdir()
            decision = Decision(
                "scratch", str(outside), "planned", "orphan", action="remove-orphan-scratch"
            )
            _remove_scratch(config, mock.Mock(warnings=[]), decision)
            self.assertEqual(decision.outcome, "failed")
            self.assertIn("outside", decision.error)
            self.assertTrue(outside.exists())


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
